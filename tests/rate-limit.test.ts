import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// checkRateLimit is a fixed-window counter in Postgres. The database is the one
// thing replaced here: a stand-in for the upsert that records the values it was
// given and returns the count the test wants, so the window arithmetic and the
// allowed/remaining decision run for real.

let upsertedValues: { bucketKey: string; windowStart: Date } | undefined;
let nextCount = 1;

vi.mock("@/lib/db", () => ({
  db: {
    insert: () => ({
      values: (values: { bucketKey: string; windowStart: Date }) => {
        upsertedValues = values;
        return {
          onConflictDoUpdate: () => ({
            returning: async () => [{ count: nextCount }],
          }),
        };
      },
    }),
  },
}));

import { checkRateLimit } from "@/lib/rate-limit";

beforeEach(() => {
  upsertedValues = undefined;
  nextCount = 1;
  vi.useFakeTimers();
  // 12:07:30 UTC
  vi.setSystemTime(new Date("2026-03-01T12:07:30.000Z"));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("checkRateLimit", () => {
  it("allows requests up to the limit and refuses the next one", async () => {
    nextCount = 5;
    expect(
      await checkRateLimit({
        action: "a",
        key: "k",
        limit: 5,
        windowMinutes: 15,
      })
    ).toMatchObject({ allowed: true, remaining: 0 });
    nextCount = 6;
    expect(
      await checkRateLimit({
        action: "a",
        key: "k",
        limit: 5,
        windowMinutes: 15,
      })
    ).toMatchObject({ allowed: false, remaining: 0 });
  });

  it("buckets by action and key within a window aligned to the clock", async () => {
    await checkRateLimit({
      action: "sign_in",
      key: "a@example.com",
      limit: 10,
      windowMinutes: 15,
    });
    expect(upsertedValues?.bucketKey).toBe("sign_in:a@example.com");
    expect(upsertedValues?.windowStart.toISOString()).toBe(
      "2026-03-01T12:00:00.000Z"
    );
  });

  it("reports how many seconds are left in the window", async () => {
    const result = await checkRateLimit({
      action: "a",
      key: "k",
      limit: 5,
      windowMinutes: 15,
    });
    // 12:07:30 -> window ends 12:15:00
    expect(result.resetInSeconds).toBe(450);
  });

  it("supports windows shorter than a minute without float drift", async () => {
    // Better Auth's rules are in seconds (10s, 60s), passed as minutes.
    const result = await checkRateLimit({
      action: "a",
      key: "k",
      limit: 3,
      windowMinutes: 10 / 60,
    });
    expect(upsertedValues?.windowStart.toISOString()).toBe(
      "2026-03-01T12:07:30.000Z"
    );
    expect(result.resetInSeconds).toBe(10);
  });
});
