import { beforeEach, describe, expect, it, vi } from "vitest";

// The next/headers helpers back layouts, pages and server actions. Server
// actions (and the /orbit pages) are reachable with client-chosen headers, so
// the helpers must never believe x-user-* — only a real session counts.

const getSession = vi.fn();
let requestHeaders = new Headers();

vi.mock("next/headers", () => ({
  headers: async () => requestHeaders,
}));

vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT:${to}`);
  },
}));

vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: (...args: unknown[]) => getSession(...args) } },
}));

const FORGED = {
  "x-user-id": "attacker",
  "x-user-name": "Mallory",
  "x-user-email": "mallory@example.com",
  "x-user-role": "admin",
};

function sessionFor(overrides: Record<string, unknown> = {}) {
  return {
    session: { id: "s1" },
    user: {
      id: "u1",
      name: "Real Admin",
      email: "admin@example.com",
      role: "admin",
      banned: false,
      ...overrides,
    },
  };
}

beforeEach(() => {
  getSession.mockReset();
  requestHeaders = new Headers(FORGED);
});

describe("getSessionUser", () => {
  it("ignores forged x-user-* headers when there is no session", async () => {
    getSession.mockResolvedValue(null);
    const { getSessionUser } = await import("@/lib/authz");
    expect(await getSessionUser()).toBeNull();
  });

  it("returns the session user, not the forged header identity", async () => {
    getSession.mockResolvedValue(
      sessionFor({ id: "u1", role: "agent", name: "Real" })
    );
    const { getSessionUser } = await import("@/lib/authz");
    expect(await getSessionUser()).toEqual({
      id: "u1",
      name: "Real",
      email: "admin@example.com",
      role: "agent",
    });
  });

  it("validates through auth.api.getSession with the request headers", async () => {
    getSession.mockResolvedValue(sessionFor());
    const { getSessionUser } = await import("@/lib/authz");
    await getSessionUser();
    const arg = getSession.mock.calls[0][0] as {
      headers: Headers;
      query?: { disableCookieCache?: boolean };
    };
    expect(arg.headers).toBe(requestHeaders);
    expect(arg.query?.disableCookieCache).toBeUndefined();
  });

  it("treats a banned user as no user", async () => {
    getSession.mockResolvedValue(sessionFor({ banned: true }));
    const { getSessionUser } = await import("@/lib/authz");
    expect(await getSessionUser()).toBeNull();
  });

  it("falls back to empty strings for a missing name or role", async () => {
    getSession.mockResolvedValue(sessionFor({ name: null, role: null }));
    const { getSessionUser } = await import("@/lib/authz");
    expect(await getSessionUser()).toMatchObject({ name: "", role: "" });
  });
});

describe("requireSession", () => {
  it("redirects to /login when there is no session", async () => {
    getSession.mockResolvedValue(null);
    const { requireSession } = await import("@/lib/authz");
    await expect(requireSession()).rejects.toThrow("REDIRECT:/login");
  });

  it("redirects a banned user to /login like the no-session case", async () => {
    getSession.mockResolvedValue(sessionFor({ banned: true }));
    const { requireSession } = await import("@/lib/authz");
    await expect(requireSession()).rejects.toThrow("REDIRECT:/login");
  });

  it("returns the full session for a valid user", async () => {
    const session = sessionFor({ role: "agent" });
    getSession.mockResolvedValue(session);
    const { requireSession } = await import("@/lib/authz");
    expect(await requireSession()).toBe(session);
  });
});

describe("requireAdmin", () => {
  it("redirects to /login when forged admin headers carry no session", async () => {
    getSession.mockResolvedValue(null);
    const { requireAdmin } = await import("@/lib/authz");
    await expect(requireAdmin()).rejects.toThrow("REDIRECT:/login");
  });

  it("redirects a real agent to /tickets even if the headers claim admin", async () => {
    getSession.mockResolvedValue(sessionFor({ role: "agent" }));
    const { requireAdmin } = await import("@/lib/authz");
    await expect(requireAdmin()).rejects.toThrow("REDIRECT:/tickets");
  });

  it("redirects a banned admin to /login", async () => {
    getSession.mockResolvedValue(sessionFor({ banned: true }));
    const { requireAdmin } = await import("@/lib/authz");
    await expect(requireAdmin()).rejects.toThrow("REDIRECT:/login");
  });

  it("returns a real admin", async () => {
    getSession.mockResolvedValue(sessionFor());
    const { requireAdmin } = await import("@/lib/authz");
    expect(await requireAdmin()).toMatchObject({
      id: "u1",
      role: "admin",
    });
  });
});

describe("requireAgent", () => {
  it("redirects to /login when forged headers carry no session", async () => {
    getSession.mockResolvedValue(null);
    const { requireAgent } = await import("@/lib/authz");
    await expect(requireAgent()).rejects.toThrow("REDIRECT:/login");
  });

  it("redirects a user with a non-agent role to /login", async () => {
    getSession.mockResolvedValue(sessionFor({ role: "customer" }));
    const { requireAgent } = await import("@/lib/authz");
    await expect(requireAgent()).rejects.toThrow("REDIRECT:/login");
  });

  it("accepts agents and admins", async () => {
    const { requireAgent } = await import("@/lib/authz");
    getSession.mockResolvedValue(sessionFor({ role: "agent" }));
    expect(await requireAgent()).toMatchObject({ role: "agent" });
    getSession.mockResolvedValue(sessionFor({ role: "admin" }));
    expect(await requireAgent()).toMatchObject({ role: "admin" });
  });
});

describe("the *FromRequest helpers", () => {
  it("still read the proxy-injected headers unchanged", async () => {
    const { getSessionUserFromRequest } = await import("@/lib/authz");
    const request = new Request("http://localhost/api/users", {
      headers: FORGED,
    });
    expect(getSessionUserFromRequest(request)).toEqual({
      id: "attacker",
      name: "Mallory",
      email: "mallory@example.com",
      role: "admin",
    });
    expect(getSession).not.toHaveBeenCalled();
  });

  it("decodes the percent-encoded name and email the proxy sends", async () => {
    const { getSessionUserFromRequest } = await import("@/lib/authz");
    const request = new Request("http://localhost/api/users", {
      headers: {
        "x-user-id": "u1",
        "x-user-name": encodeURIComponent("张伟\nSecond"),
        "x-user-email": encodeURIComponent("jané@example.com"),
        "x-user-role": "agent",
      },
    });
    expect(getSessionUserFromRequest(request)).toEqual({
      id: "u1",
      name: "张伟\nSecond",
      email: "jané@example.com",
      role: "agent",
    });
  });

  it("falls back to the raw value when a header is not valid percent-encoding", async () => {
    const { getSessionUserFromRequest } = await import("@/lib/authz");
    const request = new Request("http://localhost/api/users", {
      headers: {
        "x-user-id": "u1",
        "x-user-name": "100%",
        "x-user-role": "agent",
      },
    });
    expect(getSessionUserFromRequest(request)).toMatchObject({
      name: "100%",
      email: "",
    });
  });
});
