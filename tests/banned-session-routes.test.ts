import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Better Auth's admin plugin only stops a banned user from getting a NEW
// session. A session cookie issued before the ban still resolves through
// auth.api.getSession, so every agent-session check must also look at
// user.banned. A banned agent has to get exactly the response a non-agent
// gets, so existing callers see no new status codes.

const getSession = vi.fn();
const checkRateLimit = vi.fn();
const authorizeChannel = vi.fn();

vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: (...args: unknown[]) => getSession(...args) } },
}));

// Any query after a refused session is a bug: the guard must run first.
vi.mock("@/lib/db", () => {
  const touched = () => {
    throw new Error("db touched before the session check refused the caller");
  };
  return {
    db: new Proxy({}, { get: touched }),
    dbClient: new Proxy({}, { get: touched }),
  };
});

vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: (...args: unknown[]) => checkRateLimit(...args),
  getClientIp: () => "203.0.113.9",
}));

vi.mock("@/lib/realtime", () => ({
  authorizeChannel: (...args: unknown[]) => authorizeChannel(...args),
}));

vi.mock("@/lib/tickets/merge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tickets/merge")>()),
  forwardMergedTicket: async (ticketId: string, token?: string) => ({
    ticketId,
    token,
  }),
  resolveMergedTicketId: async (ticketId: string) => ticketId,
}));

function sessionFor(overrides: Record<string, unknown> = {}) {
  return {
    session: { id: "s1" },
    user: {
      id: "u1",
      name: "Agent",
      email: "agent@example.com",
      role: "agent",
      banned: false,
      ...overrides,
    },
  };
}

const BANNED_AGENT = sessionFor({ banned: true });
const BANNED_ADMIN = sessionFor({ role: "admin", banned: true });

function json(url: string, method: string, body: unknown = {}) {
  return new NextRequest(`http://localhost${url}`, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function replyForm(extra: Record<string, string> = {}) {
  const form = new FormData();
  form.set("content", "hello");
  for (const [key, value] of Object.entries(extra)) {
    form.set(key, value);
  }
  return new NextRequest("http://localhost/api/tickets/t1/comments", {
    method: "POST",
    body: form,
  });
}

const ticketParams = { params: Promise.resolve({ id: "t1" }) };
const tagParams = { params: Promise.resolve({ id: "t1", tagId: "g1" }) };
const attachmentParams = {
  params: Promise.resolve({ id: "t1", attachmentId: "a1" }),
};

type RouteCall = () => Promise<Response>;

// Each entry is one route + method whose existing answer to "no valid agent
// session" is 401, and so must be 401 for a banned agent too.
const AGENT_ROUTES: Array<[string, RouteCall]> = [
  [
    "GET /api/tags",
    async () =>
      (await import("@/app/api/tags/route")).GET(
        new NextRequest("http://localhost/api/tags?q=a")
      ),
  ],
  [
    "GET /api/tickets/drafts",
    async () =>
      (await import("@/app/api/tickets/drafts/route")).GET(
        new NextRequest("http://localhost/api/tickets/drafts?ids=a")
      ),
  ],
  [
    "PATCH /api/tickets/table-columns",
    async () =>
      (await import("@/app/api/tickets/table-columns/route")).PATCH(
        json("/api/tickets/table-columns", "PATCH")
      ),
  ],
  [
    "GET /api/tickets/[id]",
    async () =>
      (await import("@/app/api/tickets/[id]/route")).GET(
        new NextRequest("http://localhost/api/tickets/t1"),
        ticketParams
      ),
  ],
  [
    "PATCH /api/tickets/[id]",
    async () =>
      (await import("@/app/api/tickets/[id]/route")).PATCH(
        json("/api/tickets/t1", "PATCH"),
        ticketParams
      ),
  ],
  [
    "PUT /api/tickets/[id]/draft",
    async () =>
      (await import("@/app/api/tickets/[id]/draft/route")).PUT(
        json("/api/tickets/t1/draft", "PUT"),
        ticketParams
      ),
  ],
  [
    "DELETE /api/tickets/[id]/draft",
    async () =>
      (await import("@/app/api/tickets/[id]/draft/route")).DELETE(
        json("/api/tickets/t1/draft", "DELETE"),
        ticketParams
      ),
  ],
  [
    "PATCH /api/tickets/[id]/custom-fields",
    async () =>
      (await import("@/app/api/tickets/[id]/custom-fields/route")).PATCH(
        json("/api/tickets/t1/custom-fields", "PATCH"),
        ticketParams
      ),
  ],
  [
    "POST /api/tickets/[id]/tags",
    async () =>
      (await import("@/app/api/tickets/[id]/tags/route")).POST(
        json("/api/tickets/t1/tags", "POST", { name: "x" }),
        ticketParams
      ),
  ],
  [
    "DELETE /api/tickets/[id]/tags/[tagId]",
    async () =>
      (await import("@/app/api/tickets/[id]/tags/[tagId]/route")).DELETE(
        json("/api/tickets/t1/tags/g1", "DELETE"),
        tagParams
      ),
  ],
  [
    "DELETE /api/tickets/[id]/attachments/[attachmentId]",
    async () =>
      (
        await import("@/app/api/tickets/[id]/attachments/[attachmentId]/route")
      ).DELETE(
        json("/api/tickets/t1/attachments/a1", "DELETE"),
        attachmentParams
      ),
  ],
  [
    "GET /api/tickets/[id]/links (getTicketAgent)",
    async () =>
      (await import("@/app/api/tickets/[id]/links/route")).GET(
        new NextRequest("http://localhost/api/tickets/t1/links"),
        ticketParams
      ),
  ],
  [
    "POST /api/tickets/merge (getTicketAgent)",
    async () =>
      (await import("@/app/api/tickets/merge/route")).POST(
        json("/api/tickets/merge", "POST")
      ),
  ],
  [
    "POST /api/tickets/[id]/split (getTicketAgent)",
    async () =>
      (await import("@/app/api/tickets/[id]/split/route")).POST(
        json("/api/tickets/t1/split", "POST"),
        ticketParams
      ),
  ],
];

// Admin-only routes: a banned admin must get the same 401 a non-admin gets.
const ADMIN_ROUTES: Array<[string, RouteCall]> = [
  [
    "PATCH /api/tickets/bulk",
    async () =>
      (await import("@/app/api/tickets/bulk/route")).PATCH(
        json("/api/tickets/bulk", "PATCH")
      ),
  ],
  [
    "DELETE /api/tickets/bulk",
    async () =>
      (await import("@/app/api/tickets/bulk/route")).DELETE(
        json("/api/tickets/bulk", "DELETE")
      ),
  ],
  [
    "DELETE /api/tickets/[id]",
    async () =>
      (await import("@/app/api/tickets/[id]/route")).DELETE(
        json("/api/tickets/t1", "DELETE"),
        ticketParams
      ),
  ],
];

beforeEach(() => {
  getSession.mockReset();
  checkRateLimit.mockReset();
  authorizeChannel.mockReset();
  checkRateLimit.mockResolvedValue({ allowed: false });
});

describe("a banned agent on agent-session ticket routes", () => {
  it.each(AGENT_ROUTES)(
    "%s returns 401 for a banned agent",
    async (_name, call) => {
      getSession.mockResolvedValue(BANNED_AGENT);
      const res = await call();
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "Unauthorized." });
    }
  );

  it.each(AGENT_ROUTES)(
    "%s returns 401 for a banned admin",
    async (_name, call) => {
      getSession.mockResolvedValue(BANNED_ADMIN);
      const res = await call();
      expect(res.status).toBe(401);
    }
  );

  it.each(AGENT_ROUTES)(
    "%s still returns 401 with no session at all",
    async (_name, call) => {
      getSession.mockResolvedValue(null);
      const res = await call();
      expect(res.status).toBe(401);
    }
  );
});

describe("a banned admin on admin-only ticket routes", () => {
  it.each(ADMIN_ROUTES)(
    "%s returns 401 for a banned admin",
    async (_name, call) => {
      getSession.mockResolvedValue(BANNED_ADMIN);
      const res = await call();
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "Unauthorized." });
    }
  );
});

describe("routes shared with customers (token branch untouched)", () => {
  it("close without a token: banned agent gets the no-actor 401", async () => {
    getSession.mockResolvedValue(BANNED_AGENT);
    const { PATCH } = await import("@/app/api/tickets/[id]/close/route");
    const res = await PATCH(
      json("/api/tickets/t1/close", "PATCH"),
      ticketParams
    );
    expect(res.status).toBe(401);
    expect(checkRateLimit).not.toHaveBeenCalled();
  });

  it("reopen without a token: banned agent gets the no-actor 401", async () => {
    getSession.mockResolvedValue(BANNED_AGENT);
    const { PATCH } = await import("@/app/api/tickets/[id]/reopen/route");
    const res = await PATCH(
      json("/api/tickets/t1/reopen", "PATCH"),
      ticketParams
    );
    expect(res.status).toBe(401);
    expect(checkRateLimit).not.toHaveBeenCalled();
  });

  it("comments without a token: banned agent gets 401", async () => {
    getSession.mockResolvedValue(BANNED_AGENT);
    const { POST } = await import("@/app/api/tickets/[id]/comments/route");
    const res = await POST(replyForm(), ticketParams);
    expect(res.status).toBe(401);
  });

  it("close with a token: a banned agent is handled as a customer", async () => {
    getSession.mockResolvedValue(BANNED_AGENT);
    const { PATCH } = await import("@/app/api/tickets/[id]/close/route");
    const res = await PATCH(
      json("/api/tickets/t1/close", "PATCH", { token: "customer-token" }),
      ticketParams
    );
    // Reached the token branch (rate-limited, 429 from the mock), not the agent one.
    expect(checkRateLimit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "ticket_close" })
    );
    expect(res.status).toBe(429);
  });

  it("reopen with a token: a banned agent is handled as a customer", async () => {
    getSession.mockResolvedValue(BANNED_AGENT);
    const { PATCH } = await import("@/app/api/tickets/[id]/reopen/route");
    const res = await PATCH(
      json("/api/tickets/t1/reopen", "PATCH", { token: "customer-token" }),
      ticketParams
    );
    expect(checkRateLimit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "ticket_reopen" })
    );
    expect(res.status).toBe(429);
  });

  it("comments with a token: token branch wins, as before", async () => {
    getSession.mockResolvedValue(BANNED_AGENT);
    const { POST } = await import("@/app/api/tickets/[id]/comments/route");
    const res = await POST(
      replyForm({ token: "customer-token" }),
      ticketParams
    );
    expect(checkRateLimit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "ticket_comment" })
    );
    expect(res.status).toBe(429);
  });
});

describe("POST /api/pusher/auth", () => {
  function channelRequest(channel: string, token?: string) {
    const form = new FormData();
    form.set("socket_id", "1.2");
    form.set("channel_name", channel);
    if (token) {
      form.set("token", token);
    }
    return new NextRequest("http://localhost/api/pusher/auth", {
      method: "POST",
      body: form,
    });
  }

  async function post(channel: string, token?: string) {
    const { POST } = await import("@/app/api/pusher/auth/route");
    return POST(channelRequest(channel, token));
  }

  it("refuses a banned agent the ticket list channel, like a non-agent", async () => {
    getSession.mockResolvedValue(BANNED_AGENT);
    expect((await post("private-tickets")).status).toBe(403);
    expect(authorizeChannel).not.toHaveBeenCalled();
  });

  it("refuses a banned agent their own bell channel", async () => {
    getSession.mockResolvedValue(BANNED_AGENT);
    expect((await post("private-user-u1")).status).toBe(403);
    expect(authorizeChannel).not.toHaveBeenCalled();
  });

  it("refuses a banned agent a ticket channel without a token", async () => {
    getSession.mockResolvedValue(BANNED_AGENT);
    expect((await post("private-ticket-t1")).status).toBe(403);
    expect(authorizeChannel).not.toHaveBeenCalled();
  });

  it("still lets a valid agent subscribe", async () => {
    getSession.mockResolvedValue(sessionFor());
    authorizeChannel.mockResolvedValue({ auth: "signed" });
    const res = await post("private-tickets");
    expect(res.status).toBe(200);
    expect(authorizeChannel).toHaveBeenCalledWith("1.2", "private-tickets");
  });
});
