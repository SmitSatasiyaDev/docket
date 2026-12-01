import { APIError } from "better-auth/api";
import { SIGN_IN_DISABLED_ERRORS } from "@/lib/login-errors";

// The body of Better Auth's `hooks.before`, kept apart from lib/auth.ts so it
// can be tested without that module's top-level await and database import.

export type PolicySettings = {
  passwordLoginEnabled: boolean;
  magicLinkEnabled: boolean;
  googleLoginEnabled: boolean;
};

/** The slice of the hook context this policy reads. `request` is set only when
 * the call arrived over HTTP; in-process `auth.api.*` calls never set it, even
 * when they pass `headers`. `body` is the parsed request body, not yet
 * validated by the endpoint. */
export type AuthPolicyContext = {
  path: string;
  /** Route parameters. `path` is the endpoint's template (`/callback/:id`),
   * not the URL, so the provider is read from here. */
  params?: Record<string, string | undefined> | undefined;
  body?: unknown;
  request?: Request | undefined;
};

/** The shape of `checkRateLimit` in lib/rate-limit.ts, passed in so this file
 * stays free of the database import. */
export type AuthRateLimiter = (opts: {
  action: string;
  key: string;
  limit: number;
  windowMinutes: number;
}) => Promise<{ allowed: boolean }>;

/** Attempts allowed per email address per window, over HTTP. Better Auth's own
 * limiter is per IP; these stop one account being guessed at, or one inbox
 * being flooded with links, from many addresses. */
export const AUTH_EMAIL_LIMITS = {
  signIn: { limit: 10, windowMinutes: 15 },
  magicLink: { limit: 5, windowMinutes: 15 },
  passwordReset: { limit: 5, windowMinutes: 15 },
} as const;

// The two completion steps are reached by following a link (the emailed
// magic link, Google's redirect back), so a JSON 403 would leave the person on
// a blank page of raw JSON. Send them to the login form with a reason instead.
// The location is relative on purpose: the browser resolves it against the
// public URL it used, which a reverse proxy may differ from the configured one.
function redirectToLogin(error: string): APIError {
  return new APIError("FOUND", undefined, {
    location: `/login?error=${error}`,
  });
}

function emailFromBody(body: unknown): string | null {
  if (typeof body !== "object" || body === null || !("email" in body)) {
    return null;
  }
  const { email } = body;
  if (typeof email !== "string") {
    return null;
  }
  return email.trim().toLowerCase() || null;
}

/** Enforces, server-side, the rules the UI only hints at: no public password
 * sign-up, the admin-configured sign-in method toggles, and a per-email cap on
 * sign-in, magic-link and reset requests. Throws an `APIError` to refuse;
 * returns undefined to let the call proceed. */
export async function enforceAuthPolicy(
  ctx: AuthPolicyContext,
  getSettings: () => Promise<PolicySettings>,
  checkLimit: AuthRateLimiter
): Promise<void> {
  // Docket has no self-registration. Accounts are created by in-process calls
  // (setup wizard, scripts, bootstrap) which carry no ctx.request, so refusing
  // every HTTP sign-up leaves them untouched. This also stops the 422
  // "user already exists" response from confirming which emails are staff.
  if (ctx.path === "/sign-up/email" && ctx.request) {
    throw new APIError("FORBIDDEN", {
      message: "Sign-up is disabled.",
    });
  }

  // Better Auth's admin plugin exposes set-role (any role string), remove-user
  // (skips the app's anonymization and last-admin guard) and impersonate-user
  // (writes no audit entry) to any admin session. Docket's own /api/users and
  // Orbit actions apply those guards, and nothing in the app calls these over
  // HTTP, so refuse them all. In-process calls such as
  // auth.api.setUserPassword carry no ctx.request and are unaffected.
  if (ctx.path.startsWith("/admin/") && ctx.request) {
    throw new APIError("FORBIDDEN", {
      message: "Not available.",
    });
  }

  const isPasswordSignIn = ctx.path === "/sign-in/email";
  const isMagicLinkRequest = ctx.path === "/sign-in/magic-link";
  const isSocialSignIn = ctx.path === "/sign-in/social";
  const isMagicLinkVerify = ctx.path === "/magic-link/verify";
  const isGoogleCallback =
    ctx.path === "/callback/:id" && ctx.params?.id === "google";
  const isPasswordReset =
    ctx.path === "/request-password-reset" || ctx.path === "/reset-password";
  if (
    !(
      isPasswordSignIn ||
      isMagicLinkRequest ||
      isSocialSignIn ||
      isMagicLinkVerify ||
      isGoogleCallback ||
      isPasswordReset
    )
  ) {
    return;
  }

  const settings = await getSettings();
  if (isPasswordSignIn && !settings.passwordLoginEnabled) {
    throw new APIError("FORBIDDEN", {
      message: "Password sign-in is disabled.",
    });
  }
  if (isMagicLinkRequest && !settings.magicLinkEnabled) {
    throw new APIError("FORBIDDEN", {
      message: "Magic link sign-in is disabled.",
    });
  }
  if (isSocialSignIn && !settings.googleLoginEnabled) {
    throw new APIError("FORBIDDEN", {
      message: "Google sign-in is disabled.",
    });
  }
  // Turning a method off also stops links already in flight: a magic link
  // emailed before the toggle, or a Google round trip started before it.
  if (isMagicLinkVerify && !settings.magicLinkEnabled) {
    throw redirectToLogin(SIGN_IN_DISABLED_ERRORS.magicLink);
  }
  if (isGoogleCallback && !settings.googleLoginEnabled) {
    throw redirectToLogin(SIGN_IN_DISABLED_ERRORS.google);
  }
  // Nothing to reset into if password login itself is off.
  if (isPasswordReset && !settings.passwordLoginEnabled) {
    throw new APIError("FORBIDDEN", {
      message: "Password sign-in is disabled.",
    });
  }

  // In-process calls (no ctx.request) are our own code, not a guessing client.
  if (!ctx.request) {
    return;
  }
  const limit = emailLimitFor(ctx.path);
  const email = emailFromBody(ctx.body);
  if (!(limit && email)) {
    return;
  }
  // Counted whether or not the account exists, and refused with the same
  // error either way, so the limit cannot be used to find out who has one.
  const { allowed } = await checkLimit({
    action: limit.action,
    key: email,
    limit: limit.limit,
    windowMinutes: limit.windowMinutes,
  });
  if (!allowed) {
    throw new APIError("TOO_MANY_REQUESTS", {
      message: "Too many attempts. Please try again later.",
    });
  }
}

function emailLimitFor(path: string) {
  switch (path) {
    case "/sign-in/email":
      return { action: "auth_sign_in_email", ...AUTH_EMAIL_LIMITS.signIn };
    case "/sign-in/magic-link":
      return {
        action: "auth_magic_link_email",
        ...AUTH_EMAIL_LIMITS.magicLink,
      };
    case "/request-password-reset":
      return {
        action: "auth_password_reset_email",
        ...AUTH_EMAIL_LIMITS.passwordReset,
      };
    default:
      return null;
  }
}
