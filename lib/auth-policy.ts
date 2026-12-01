import { APIError } from "better-auth/api";

// The body of Better Auth's `hooks.before`, kept apart from lib/auth.ts so it
// can be tested without that module's top-level await and database import.

export type PolicySettings = {
  passwordLoginEnabled: boolean;
  magicLinkEnabled: boolean;
  googleLoginEnabled: boolean;
};

/** The slice of the hook context this policy reads. `request` is set only when
 * the call arrived over HTTP; in-process `auth.api.*` calls never set it, even
 * when they pass `headers`. */
export type AuthPolicyContext = {
  path: string;
  request?: Request | undefined;
};

/** Enforces, server-side, the rules the UI only hints at: no public password
 * sign-up, and the admin-configured sign-in method toggles. Throws an
 * `APIError` to refuse; returns undefined to let the call proceed. */
export async function enforceAuthPolicy(
  ctx: AuthPolicyContext,
  getSettings: () => Promise<PolicySettings>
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

  const isPasswordSignIn = ctx.path === "/sign-in/email";
  const isMagicLinkRequest = ctx.path === "/sign-in/magic-link";
  const isSocialSignIn = ctx.path === "/sign-in/social";
  const isPasswordReset =
    ctx.path === "/request-password-reset" || ctx.path === "/reset-password";
  if (
    !(
      isPasswordSignIn ||
      isMagicLinkRequest ||
      isSocialSignIn ||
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
  // Nothing to reset into if password login itself is off.
  if (isPasswordReset && !settings.passwordLoginEnabled) {
    throw new APIError("FORBIDDEN", {
      message: "Password sign-in is disabled.",
    });
  }
}
