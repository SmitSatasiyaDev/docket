import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getTicketAgent } from "@/lib/tickets/agent-session";

// getTicketAgent backs the /api/tickets/* routes that sit outside proxy.ts, so
// it must apply the same "banned means signed out" rule the proxy does.

const getSession = vi.fn();

vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: (...args: unknown[]) => getSession(...args) } },
}));

function sessionFor(overrides: Record<string, unknown> = {}) {
  return {
    session: { id: "s1" },
    user: {
      id: "u1",
      name: "Agent One",
      email: "agent@example.com",
      role: "agent",
      banned: false,
      ...overrides,
    },
  };
}

const request = () => new NextRequest("http://localhost/api/tickets/t1/links");

beforeEach(() => {
  getSession.mockReset();
});

describe("getTicketAgent", () => {
  it("returns the agent for a valid agent session", async () => {
    getSession.mockResolvedValue(sessionFor());
    expect(await getTicketAgent(request())).toEqual({
      id: "u1",
      name: "Agent One",
      email: "agent@example.com",
      role: "agent",
    });
  });

  it("returns the admin for a valid admin session", async () => {
    getSession.mockResolvedValue(sessionFor({ role: "admin" }));
    expect(await getTicketAgent(request())).toMatchObject({ role: "admin" });
  });

  it("returns null for a banned agent", async () => {
    getSession.mockResolvedValue(sessionFor({ banned: true }));
    expect(await getTicketAgent(request())).toBeNull();
  });

  it("returns null for a banned admin", async () => {
    getSession.mockResolvedValue(sessionFor({ role: "admin", banned: true }));
    expect(await getTicketAgent(request())).toBeNull();
  });

  it("treats a missing banned flag as not banned", async () => {
    getSession.mockResolvedValue(sessionFor({ banned: null }));
    expect(await getTicketAgent(request())).toMatchObject({ id: "u1" });
  });

  it("returns null with no session or a non-agent role", async () => {
    getSession.mockResolvedValue(null);
    expect(await getTicketAgent(request())).toBeNull();
    getSession.mockResolvedValue(sessionFor({ role: "user" }));
    expect(await getTicketAgent(request())).toBeNull();
  });
});
