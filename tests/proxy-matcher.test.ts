import { describe, expect, it, vi } from "vitest";
import { isProtectedPagePath } from "@/lib/protected-routes";

// proxy.ts imports the Better Auth singleton, which opens a DB pool.
vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: vi.fn() } },
}));

describe("proxy matcher", () => {
  it("covers /orbit so the proxy validates the session and injects the headers", async () => {
    const { config } = await import("../proxy");
    expect(config.matcher).toContain("/orbit/:path*");
  });

  it("keeps the existing admin matchers", async () => {
    const { config } = await import("../proxy");
    expect(config.matcher).toContain("/admin/:path*");
    expect(config.matcher).toContain("/api/admin/:path*");
  });
});

describe("protected page prefixes", () => {
  it("treats /orbit pages as protected", () => {
    expect(isProtectedPagePath("/orbit")).toBe(true);
    expect(isProtectedPagePath("/orbit/users")).toBe(true);
  });

  it("does not match lookalike paths", () => {
    expect(isProtectedPagePath("/orbital")).toBe(false);
  });
});

describe("proxy admin-only branch", () => {
  async function run(pathname: string, role: string) {
    const { proxy } = await import("../proxy");
    const { auth } = await import("@/lib/auth");
    vi.mocked(auth.api.getSession).mockResolvedValue({
      session: { id: "s" },
      user: {
        id: "u",
        name: "n",
        email: "e@example.com",
        role,
        banned: false,
      },
    } as never);
    const { NextRequest } = await import("next/server");
    return proxy(new NextRequest(`http://localhost${pathname}`));
  }

  it("redirects a non-admin agent away from /orbit", async () => {
    const res = await run("/orbit/users", "agent");
    expect(res.status).toBe(307);
    expect(new URL(res.headers.get("location") ?? "").pathname).toBe(
      "/tickets"
    );
  });

  it("lets an admin through /orbit", async () => {
    const res = await run("/orbit", "admin");
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.get("x-middleware-next")).toBe("1");
  });
});
