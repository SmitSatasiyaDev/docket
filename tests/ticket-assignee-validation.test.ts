import { getTableName } from "drizzle-orm";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Assigning a ticket must target a real, active agent or admin. The bulk route
// always checked that; PATCH /api/tickets/[id] stored whatever id it was sent.

type Row = Record<string, unknown>;

const getSession = vi.fn();
const dispatchWebhookEvent = vi.fn();

let rows: Record<string, Row[]> = {};
let writes: { kind: "update" | "insert"; table: string; values: unknown }[] =
  [];

function tableName(table: unknown): string {
  return getTableName(table as Parameters<typeof getTableName>[0]);
}

vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: (table: unknown) => ({
        where: () => ({
          limit: async () => rows[tableName(table)] ?? [],
          // bulk route: the ticket-id lookup is awaited without .limit()
          // biome-ignore lint/suspicious/noThenProperty: stands in for a Drizzle query builder.
          then: (resolve: (value: Row[]) => unknown) =>
            resolve(rows[tableName(table)] ?? []),
        }),
      }),
    }),
    update: (table: unknown) => ({
      set: (values: unknown) => ({
        where: async () => {
          writes.push({ kind: "update", table: tableName(table), values });
          return [];
        },
      }),
    }),
    insert: (table: unknown) => ({
      values: async (values: unknown) => {
        writes.push({ kind: "insert", table: tableName(table), values });
      },
    }),
  },
}));
vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: (...args: unknown[]) => getSession(...args) } },
}));
vi.mock("@/lib/audit", () => ({ audit: vi.fn() }));
vi.mock("@/lib/tags", () => ({ getTicketTags: async () => [] }));
vi.mock("@/lib/ticket-config", () => ({
  getTicketCategories: async () => [],
  getTicketPriorities: async () => [{ slug: "normal" }, { slug: "high" }],
  getTicketStatuses: async () => [],
}));
vi.mock("@/lib/tickets/merge", () => ({
  MERGED_TICKET_CHANGE_MESSAGE: "merged",
  deleteTicketsWithMergedShells: vi.fn(),
  resolveMergedTicketId: async (id: string) => id,
}));
vi.mock("@/lib/tickets/notify-status-change", () => ({
  notifyTicketStatusChange: vi.fn(),
}));
vi.mock("@/lib/webhooks/dispatch", () => ({
  dispatchWebhookEvent: (...args: unknown[]) => dispatchWebhookEvent(...args),
  ticketPayloadData: (data: unknown) => data,
}));

function patch(body: unknown) {
  return import("@/app/api/tickets/[id]/route").then(({ PATCH }) =>
    PATCH(
      new NextRequest("http://localhost/api/tickets/t1", {
        method: "PATCH",
        body: JSON.stringify(body),
      }),
      { params: Promise.resolve({ id: "t1" }) }
    )
  );
}

function user(id: string, role: string, banned = false) {
  return { id, role, banned };
}

beforeEach(() => {
  getSession.mockReset();
  getSession.mockResolvedValue({
    user: {
      id: "me",
      name: "Me",
      email: "me@example.com",
      role: "agent",
      banned: false,
    },
  });
  dispatchWebhookEvent.mockReset();
  dispatchWebhookEvent.mockResolvedValue(undefined);
  writes = [];
  rows = {
    tickets: [
      {
        id: "t1",
        ticketNumber: 7,
        subject: "Hello",
        status: "open",
        priority: "normal",
        category: "general",
        customerId: "c1",
        assignedAgentId: "a-old",
        mergedIntoTicketId: null,
        createdAt: new Date(),
      },
    ],
    customers: [{ id: "c1", name: "Cus", email: "cus@example.com" }],
    user: [],
  };
});

describe("PATCH /api/tickets/[id] with assignedAgentId", () => {
  it("rejects an id that is not a user, and writes nothing", async () => {
    rows.user = [];

    const response = await patch({ assignedAgentId: "ghost" });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid agent." });
    expect(writes).toEqual([]);
  });

  it("rejects a user who is neither agent nor admin", async () => {
    rows.user = [user("u2", "user")];

    const response = await patch({ assignedAgentId: "u2" });

    expect(response.status).toBe(400);
    expect(writes).toEqual([]);
  });

  it("rejects a banned (deactivated) agent", async () => {
    rows.user = [user("a2", "agent", true)];

    const response = await patch({ assignedAgentId: "a2" });

    expect(response.status).toBe(400);
    expect(writes).toEqual([]);
  });

  it("rejects before applying any other change in the same request", async () => {
    rows.user = [];

    const response = await patch({
      priority: "high",
      assignedAgentId: "ghost",
    });

    expect(response.status).toBe(400);
    expect(writes).toEqual([]);
  });

  it("assigns an active agent", async () => {
    rows.user = [user("a2", "agent")];

    const response = await patch({ assignedAgentId: "a2" });

    expect(response.status).toBe(200);
    expect(writes.find((w) => w.kind === "update")?.values).toMatchObject({
      assignedAgentId: "a2",
    });
  });

  it("assigns an active admin", async () => {
    rows.user = [user("a3", "admin")];

    const response = await patch({ assignedAgentId: "a3" });

    expect(response.status).toBe(200);
  });

  it("still unassigns with null, without looking anyone up", async () => {
    rows.user = [];

    const response = await patch({ assignedAgentId: null });

    expect(response.status).toBe(200);
    expect(writes.find((w) => w.kind === "update")?.values).toMatchObject({
      assignedAgentId: null,
    });
  });

  it("leaves a no-op alone: re-sending the current assignee is not checked", async () => {
    // The current assignee may have been banned since; re-sending the same id
    // changes nothing and must not start failing.
    rows.user = [user("a-old", "agent", true)];

    const response = await patch({ assignedAgentId: "a-old" });

    expect(response.status).toBe(200);
    expect(writes).toEqual([]);
  });
});

describe("PATCH /api/tickets/bulk assign", () => {
  function bulk(value: string | null) {
    getSession.mockResolvedValue({
      user: {
        id: "root",
        name: "Root",
        email: "root@example.com",
        role: "admin",
        banned: false,
      },
    });
    return import("@/app/api/tickets/bulk/route").then(({ PATCH }) =>
      PATCH(
        new NextRequest("http://localhost/api/tickets/bulk", {
          method: "PATCH",
          body: JSON.stringify({ action: "assign", ids: ["t1"], value }),
        })
      )
    );
  }

  it("rejects a banned agent the way the single-ticket PATCH does", async () => {
    rows.user = [user("a2", "agent", true)];

    const response = await bulk("a2");

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid agent." });
    expect(writes).toEqual([]);
  });

  it("assigns an active agent", async () => {
    rows.user = [user("a2", "agent")];

    const response = await bulk("a2");

    expect(response.status).toBe(200);
  });
});
