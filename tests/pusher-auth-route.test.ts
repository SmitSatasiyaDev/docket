import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// POST /api/pusher/auth lets an anonymous customer subscribe to one ticket's
// private channel by proving the ticket's customer token. The ticket and token
// must be matched by the database in one query, like every other customer route,
// so "no such ticket" and "wrong token" are the same event and the token is
// never fetched into the app to be compared there.

const getSession = vi.fn();
const authorizeChannel = vi.fn();

// What the stubbed query returns, and the WHERE it was given.
let ticketRows: { id: string }[] = [];
let selectedColumns: unknown;
const wheres: SQL[] = [];

vi.mock("@/lib/db", () => ({
  db: {
    select: (columns: unknown) => {
      selectedColumns = columns;
      return {
        from: () => ({
          where: (condition: SQL) => {
            wheres.push(condition);
            return { limit: async () => ticketRows };
          },
        }),
      };
    },
  },
}));
vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: (...args: unknown[]) => getSession(...args) } },
}));
vi.mock("@/lib/realtime", () => ({
  authorizeChannel: (...args: unknown[]) => authorizeChannel(...args),
}));

const dialect = new PgDialect();

function post(fields: Record<string, string>) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    form.set(key, value);
  }
  return new NextRequest("http://localhost/api/pusher/auth", {
    method: "POST",
    body: form,
  });
}

beforeEach(() => {
  getSession.mockReset();
  getSession.mockResolvedValue(null);
  authorizeChannel.mockReset();
  authorizeChannel.mockResolvedValue({ auth: "key:signature" });
  ticketRows = [];
  selectedColumns = undefined;
  wheres.length = 0;
});

describe("customer on a ticket channel", () => {
  it("asks the database for the ticket id and token together", async () => {
    ticketRows = [{ id: "t1" }];
    const { POST } = await import("@/app/api/pusher/auth/route");

    await POST(
      post({
        socket_id: "1.2",
        channel_name: "private-ticket-t1",
        token: "the-token",
      })
    );

    expect(wheres).toHaveLength(1);
    const { sql, params } = dialect.sqlToQuery(wheres[0]);
    expect(sql).toContain('"tickets"."id" = $');
    expect(sql).toContain('"tickets"."customer_token" = $');
    expect(params).toEqual(["t1", "the-token"]);
  });

  it("does not read the stored token back into the app", async () => {
    ticketRows = [{ id: "t1" }];
    const { POST } = await import("@/app/api/pusher/auth/route");

    await POST(
      post({
        socket_id: "1.2",
        channel_name: "private-ticket-t1",
        token: "the-token",
      })
    );

    expect(Object.keys(selectedColumns as object)).not.toContain(
      "customerToken"
    );
  });

  it("authorizes the channel when the id and token match a ticket", async () => {
    ticketRows = [{ id: "t1" }];
    const { POST } = await import("@/app/api/pusher/auth/route");

    const response = await POST(
      post({
        socket_id: "1.2",
        channel_name: "private-ticket-t1",
        token: "the-token",
      })
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ auth: "key:signature" });
    expect(authorizeChannel).toHaveBeenCalledWith("1.2", "private-ticket-t1");
  });

  it("answers a wrong token and a missing ticket identically, without authorizing", async () => {
    const { POST } = await import("@/app/api/pusher/auth/route");
    ticketRows = []; // the database found no ticket with this id and token
    const wrongToken = await POST(
      post({
        socket_id: "1.2",
        channel_name: "private-ticket-t1",
        token: "wrong",
      })
    );
    const noTicket = await POST(
      post({
        socket_id: "1.2",
        channel_name: "private-ticket-nope",
        token: "wrong",
      })
    );

    expect(wrongToken.status).toBe(403);
    expect(noTicket.status).toBe(403);
    expect(await wrongToken.json()).toEqual(await noTicket.json());
    expect(authorizeChannel).not.toHaveBeenCalled();
  });

  it("refuses a request with no token without querying", async () => {
    const { POST } = await import("@/app/api/pusher/auth/route");

    const response = await POST(
      post({ socket_id: "1.2", channel_name: "private-ticket-t1" })
    );

    expect(response.status).toBe(403);
    expect(wheres).toHaveLength(0);
  });
});

describe("agent", () => {
  it("authorizes any ticket channel with no token and no ticket lookup", async () => {
    getSession.mockResolvedValue({
      user: { id: "a1", role: "agent", banned: false },
    });
    const { POST } = await import("@/app/api/pusher/auth/route");

    const response = await POST(
      post({ socket_id: "1.2", channel_name: "private-ticket-t1" })
    );

    expect(response.status).toBe(200);
    expect(wheres).toHaveLength(0);
  });

  it("is treated as a visitor once banned", async () => {
    getSession.mockResolvedValue({
      user: { id: "a1", role: "agent", banned: true },
    });
    const { POST } = await import("@/app/api/pusher/auth/route");

    const response = await POST(
      post({ socket_id: "1.2", channel_name: "private-ticket-t1" })
    );

    expect(response.status).toBe(403);
  });
});
