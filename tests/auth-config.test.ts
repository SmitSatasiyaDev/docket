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
});
