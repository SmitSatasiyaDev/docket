import type { BetterAuthRateLimitStorage } from "better-auth";
import { checkRateLimit } from "@/lib/rate-limit";

/** Backs Better Auth's own per-IP limiter (`rateLimit.customStorage` in
 * lib/auth.ts) with Docket's Postgres rate-limit table instead of Better Auth's
 * default in-memory map, which resets on every restart and is multiplied by the
 * number of replicas. Reusing `checkRateLimit` means no extra table or
 * migration, and the daily prune job already covers the rows.
 *
 * `rule.window` is in seconds; `checkRateLimit` takes minutes. The count is a
 * fixed window aligned to the clock rather than Better Auth's rolling one, so a
 * burst straddling a boundary can reach twice the limit — the same trade-off
 * every other Docket limit makes. */
export const authRateLimitStorage: BetterAuthRateLimitStorage = {
  async consume(key, rule) {
    const { allowed, resetInSeconds } = await checkRateLimit({
      action: "better_auth",
      key,
      limit: rule.max,
      windowMinutes: rule.window / 60,
    });
    return allowed
      ? { allowed: true, retryAfter: null }
      : { allowed: false, retryAfter: resetInSeconds };
  },
};
