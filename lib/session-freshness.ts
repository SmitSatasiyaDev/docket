import { auth } from "@/lib/auth";

/** Better Auth's own default for `session.freshAge` (one day), used when the
 * option is unset-to-zero. lib/auth.ts does not set `freshAge`, so Better Auth
 * resolves it to this same value (context/create-context.mjs `sessionConfig`). */
export const DEFAULT_FRESH_AGE_SECONDS = 24 * 60 * 60;

/** True when the session was created within Better Auth's `freshAge` — the same
 * rule its `freshSessionMiddleware` applies to sensitive endpoints. A `freshAge`
 * of 0 means "never check" in Better Auth; here that would make the check
 * vanish, so it falls back to the default instead. */
export async function isSessionFresh(
  createdAt: Date | string | number,
  now: number = Date.now()
): Promise<boolean> {
  const { sessionConfig } = await auth.$context;
  const freshAgeSeconds = sessionConfig.freshAge || DEFAULT_FRESH_AGE_SECONDS;
  return now - new Date(createdAt).getTime() < freshAgeSeconds * 1000;
}
