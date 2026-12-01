/** Sample APP_SECRET values this repository publishes. Anyone can read them, so
 * an instance running on one signs customer links and encrypts integration
 * secrets with a key the whole internet knows. */
export const PUBLISHED_PLACEHOLDER_SECRETS: readonly string[] = [
  // .env.example and .env.docker.example
  "replace-with-at-least-32-random-characters",
  // Dockerfile, build stage only: lets `next build` pass env validation
  "build-time-placeholder-secret-not-used-at-runtime",
];

export const MIN_APP_SECRET_LENGTH = 32;

const HOW_TO_FIX =
  "Generate one with `openssl rand -base64 36` and set it as APP_SECRET in your .env (or your deploy platform's environment).";

/** Refuses a published placeholder and warns about a short secret.
 *
 * `buildPhase` is true while `next build` runs: the Dockerfile builds with a
 * placeholder on purpose and never uses the secret there. The runner stage does
 * not inherit it (it starts from `base`, not `build`), so a deploy that forgets
 * to set APP_SECRET has no value at runtime and fails env validation. */
export function checkAppSecret(
  secret: string,
  options: { buildPhase: boolean; warn?: (message: string) => void }
): void {
  if (options.buildPhase) {
    return;
  }
  const warn = options.warn ?? console.warn;
  const value = secret.trim();

  if (PUBLISHED_PLACEHOLDER_SECRETS.includes(value)) {
    throw new Error(
      `APP_SECRET is set to a placeholder value that is published in the Docket repository, so anyone could forge customer links and read your stored integration secrets. Refusing to start. ${HOW_TO_FIX} Changing it signs everyone out, invalidates existing my-tickets links, and makes encrypted integration secrets unreadable until re-entered in Admin > Integrations.`
    );
  }

  if (value.length < MIN_APP_SECRET_LENGTH) {
    warn(
      `[security] APP_SECRET is shorter than ${MIN_APP_SECRET_LENGTH} characters (${value.length}). A short secret is easy to guess, and it signs customer links and encrypts integration secrets. ${HOW_TO_FIX}`
    );
  }
}
