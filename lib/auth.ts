import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { createAuthMiddleware } from "better-auth/api";
import { nextCookies } from "better-auth/next-js";
import { admin } from "better-auth/plugins/admin";
import { magicLink } from "better-auth/plugins/magic-link";
import * as schema from "@/db/schema";
import { audit } from "@/lib/audit";
import { AUTH_BACKGROUND_TASKS } from "@/lib/auth-background";
import { enforceAuthPolicy } from "@/lib/auth-policy";
import { authRateLimitStorage } from "@/lib/auth-rate-limit-storage";
import { AUTH_ADVANCED_IP_OPTIONS } from "@/lib/client-ip";
import { db } from "@/lib/db";
import { enqueueEmail } from "@/lib/email";
import { magicLinkTemplate } from "@/lib/email/templates/magic-link";
import { resetPasswordTemplate } from "@/lib/email/templates/reset-password";
import { env } from "@/lib/env";
import { getGoogleOAuthSettings } from "@/lib/integration-settings";
import { checkRateLimit } from "@/lib/rate-limit";
import { getEmailBranding, getPlatformSettings } from "@/lib/settings";

// Resolved once per process into the betterAuth() singleton, since Better Auth
// builds `socialProviders` synchronously — so Google credentials changed via
// /admin/integrations need a restart. Must never throw: `next build` imports
// this against a placeholder DATABASE_URL.
let googleOAuth: Awaited<ReturnType<typeof getGoogleOAuthSettings>> = null;
try {
  googleOAuth = await getGoogleOAuthSettings();
} catch (error) {
  console.warn(
    "[auth] Could not resolve Google OAuth settings at startup — Google sign-in disabled until next restart.",
    error
  );
}

export const auth = betterAuth({
  database: drizzleAdapter(db, {
    provider: "pg",
    schema: {
      user: schema.user,
      session: schema.session,
      account: schema.account,
      verification: schema.verification,
    },
  }),
  secret: env.APP_SECRET,
  baseURL: env.NEXT_PUBLIC_APP_URL,
  emailAndPassword: {
    enabled: true,
    // Self-hosted installs may not have SMTP configured yet — password login
    // must work as a zero-dependency bootstrap path (see scripts/create-admin.ts).
    requireEmailVerification: false,
    minPasswordLength: 8,
    // A reset (emailed link, or the profile "Set a password" flow) ends every
    // session of that user, so a thief holding an old cookie is signed out when
    // the owner resets the password. The reset page signs the user straight back
    // in with the new password, so they stay signed in on that device.
    revokeSessionsOnPasswordReset: true,
    sendResetPassword: async ({ user, url }) => {
      const { html, text } = await resetPasswordTemplate({
        email: user.email,
        resetUrl: url,
      });

      const { productName } = await getEmailBranding();
      await enqueueEmail({
        to: user.email,
        subject: `Reset your ${productName} password`,
        html,
        text,
      });

      await audit({
        action: "auth.password_reset_requested",
        actorEmail: user.email,
        description: `Password reset requested for ${user.email}`,
        entityType: "user",
        metadata: { email: user.email },
      });
    },
  },
  socialProviders: {
    ...(googleOAuth
      ? {
          google: {
            clientId: googleOAuth.clientId,
            clientSecret: googleOAuth.clientSecret,
          },
        }
      : {}),
  },
  plugins: [
    admin({
      impersonationSessionDuration: 3600,
      allowImpersonatingAdmins: false,
    }),
    magicLink({
      // Only a hash of the token is written to `verification`, so a database
      // read or backup does not yield a working sign-in link. Deliberately a
      // plugin option, not the global `verification.storeIdentifier`: the
      // reset-password and email-change tokens are written and looked up as
      // raw identifiers by lib/password-setup-token.ts,
      // app/actions/reset-password.ts and lib/email-change.ts. Nothing in
      // Docket reads magic-link rows itself.
      storeToken: "hashed",
      // Unlike sendResetPassword, this needs no background task: the plugin
      // never looks the user up and calls this for every address, known or
      // not, so response time does not reveal who has an account.
      sendMagicLink: async ({ email, url }) => {
        const { html, text } = await magicLinkTemplate({
          email,
          magicLinkUrl: url,
        });

        const { productName } = await getEmailBranding();
        await enqueueEmail({
          to: email,
          subject: `Sign in to ${productName}`,
          html,
          text,
        });

        await audit({
          action: "auth.magic_link_sent",
          actorEmail: email,
          description: `Magic link sent to ${email}`,
          entityType: "user",
          metadata: { email },
        });
      },
    }),
    // Must be last: patches auth.api.* calls from Server Actions and Route
    // Handlers to actually forward Set-Cookie via next/headers. Without it they
    // compute the right cookie changes but never apply them, so the browser
    // keeps still-valid session cookies after "signing out" until they expire.
    nextCookies(),
  ],
  session: {
    cookieCache: {
      enabled: true,
      maxAge: 60,
    },
  },
  // Better Auth's per-IP limiter (on in production only, its default) and the
  // session `ip_address` read the client IP from a private header that
  // app/api/auth/[...all]/route.ts sets from TRUSTED_PROXY_HOPS and always
  // overwrites — never from the spoofable left-most X-Forwarded-For. Its
  // default rules are kept; the counters live in Postgres so they survive a
  // restart and are shared by every replica.
  // `backgroundTasks` makes the reset email (render, queue, audit) run after
  // the response, so its time is not paid only when the account exists.
  advanced: {
    ...AUTH_ADVANCED_IP_OPTIONS,
    backgroundTasks: AUTH_BACKGROUND_TASKS,
  },
  rateLimit: { customStorage: authRateLimitStorage },
  hooks: {
    // Refuse HTTP sign-up, enforce the admin-configured sign-in method toggles
    // server-side — not just hiding the button in the UI — so a disabled
    // method can't be used by posting directly to the API, and cap sign-in,
    // magic-link and reset requests per email. The rules live in
    // lib/auth-policy.ts so they can be tested in isolation.
    before: createAuthMiddleware((ctx) =>
      enforceAuthPolicy(ctx, getPlatformSettings, checkRateLimit)
    ),
  },
  databaseHooks: {
    user: {
      create: {
        after: async (user) => {
          await audit({
            action: "user.created",
            actorEmail: user.email,
            actorId: user.id,
            description: `User created: ${user.email}`,
            entityId: user.id,
            entityType: "user",
          });
        },
      },
    },
  },
});
