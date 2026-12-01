import type { BetterAuthOptions } from "better-auth";
import { describe, expect, it, vi } from "vitest";

// Settings in lib/auth.ts that the security model depends on. Importing the
// real module needs its database, email and settings imports stubbed (it reads
// Google OAuth settings at load); the Better Auth instance itself is the real one.

vi.mock("@/lib/db", async () => ({
  db: (await import("./helpers/fake-db")).createFakeDb(),
}));
vi.mock("@/lib/integration-settings", () => ({
  getGoogleOAuthSettings: async () => null,
}));
vi.mock("@/lib/email", () => ({ enqueueEmail: vi.fn() }));
vi.mock("@/lib/settings", () => ({
  getEmailBranding: async () => ({ productName: "Docket" }),
  getPlatformSettings: async () => ({}),
}));
vi.mock("@/lib/audit", () => ({ audit: vi.fn() }));

describe("lib/auth.ts", () => {
  it("signs a user out everywhere when their password is reset", async () => {
    const { auth } = await import("@/lib/auth");

    expect(auth.options.emailAndPassword?.revokeSessionsOnPasswordReset).toBe(
      true
    );
  });

  it("stores magic-link tokens hashed, so a database read does not yield a working link", async () => {
    const { auth } = await import("@/lib/auth");

    const plugin = auth.options.plugins?.find((p) => p.id === "magic-link");
    expect(plugin?.options).toMatchObject({ storeToken: "hashed" });
  });

  it("sends the reset email in the background, so response time does not reveal whether an account exists", async () => {
    const { auth } = await import("@/lib/auth");
    const { AUTH_BACKGROUND_TASKS } = await import("@/lib/auth-background");

    expect(auth.options.advanced?.backgroundTasks).toBe(AUTH_BACKGROUND_TASKS);
  });

  it("leaves verification identifiers raw, because reset and email-change tokens are written and read by Docket directly", async () => {
    const { auth } = await import("@/lib/auth");

    const options: BetterAuthOptions = auth.options;
    expect(options.verification?.storeIdentifier).toBeUndefined();
  });

  it("reads the client IP only from the private header the route handler sets", async () => {
    const { auth } = await import("@/lib/auth");
    const { CLIENT_IP_HEADER } = await import("@/lib/client-ip");

    expect(auth.options.advanced?.ipAddress?.ipAddressHeaders).toEqual([
      CLIENT_IP_HEADER,
    ]);
    expect(auth.options.advanced?.ipAddress?.disableIpTracking).toBeFalsy();
  });

  it("keeps the rate limiter on its production default, with Postgres-backed counters", async () => {
    const { auth } = await import("@/lib/auth");
    const { authRateLimitStorage } = await import(
      "@/lib/auth-rate-limit-storage"
    );

    // `enabled` unset means Better Auth's default: on in production only.
    expect(auth.options.rateLimit).not.toHaveProperty("enabled");
    expect(auth.options.rateLimit?.customStorage).toBe(authRateLimitStorage);
  });
});
