/** `error` query values on /login that say a sign-in method is switched off.
 * lib/auth-policy.ts redirects there when someone follows a magic link, or
 * comes back from Google, after an admin turned that method off. Kept apart
 * from auth-policy.ts so the login form can import it without pulling Better
 * Auth's server code into the browser bundle. */
export const SIGN_IN_DISABLED_ERRORS = {
  magicLink: "magic_link_disabled",
  google: "google_disabled",
} as const;

const MESSAGES: Record<string, string> = {
  [SIGN_IN_DISABLED_ERRORS.magicLink]:
    "Magic link sign-in is turned off. Use another sign-in method or ask your administrator.",
  [SIGN_IN_DISABLED_ERRORS.google]:
    "Google sign-in is turned off. Use another sign-in method or ask your administrator.",
};

/** The message for a `/login?error=` code, or null for no or an unknown code.
 * Only known codes map to text, so a crafted URL cannot put its own words on
 * the page. */
export function loginErrorMessage(code: string | null): string | null {
  if (!code) {
    return null;
  }
  return Object.hasOwn(MESSAGES, code) ? MESSAGES[code] : null;
}
