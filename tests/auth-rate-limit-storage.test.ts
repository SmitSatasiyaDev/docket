import { beforeEach, describe, expect, it, vi } from "vitest";

// Better Auth's limiter is handed this storage so its counters live in the
// same Postgres table as Docket's other limits: they survive restarts and are
// shared by every replica, unlike Better Auth's default in-memory store.
// checkRateLimit is the module boundary replaced here; its own window maths is
// covered in rate-limit.test.ts.

const checkRateLimit = vi.fn();
vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: (opts: unknown) => checkRateLimit(opts),
}));

import { authRateLimitStorage } from "@/lib/auth-rate-limit-storage";

beforeEach(() => {
  checkRateLimit.mockReset();
});

describe("authRateLimitStorage.consume", () => {
  it("counts the key in the shared table, converting the rule's seconds to minutes", async () => {
    checkRateLimit.mockResolvedValue({
      allowed: true,
      remaining: 2,
      resetInSeconds: 7,
    });
    const result = await authRateLimitStorage.consume(
      "203.0.113.7|/sign-in/email",
      {
        window: 10,
        max: 3,
      }
    );
    expect(result).toEqual({ allowed: true, retryAfter: null });
    expect(checkRateLimit).toHaveBeenCalledWith({
      action: "better_auth",
      key: "203.0.113.7|/sign-in/email",
      limit: 3,
      windowMinutes: 10 / 60,
    });
  });

  it("reports the seconds until the window frees up when refused", async () => {
    checkRateLimit.mockResolvedValue({
      allowed: false,
      remaining: 0,
      resetInSeconds: 42,
    });
    const result = await authRateLimitStorage.consume("k", {
      window: 60,
      max: 5,
    });
    expect(result).toEqual({ allowed: false, retryAfter: 42 });
  });
});
