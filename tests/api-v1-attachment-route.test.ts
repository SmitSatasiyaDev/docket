import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// GET /api/v1/tickets/:id/attachments/:attachmentId streams an attachment to an
// API-key holder. The filename comes from whoever uploaded the file, so it can
// hold any character.

const requireApiKey = vi.fn();
const download = vi.fn();

let attachmentRows: {
  filename: string;
  storageKey: string;
  mimeType: string;
}[] = [];
const wheres: SQL[] = [];

vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: (condition: SQL) => {
          wheres.push(condition);
          return { limit: async () => attachmentRows };
        },
      }),
    }),
  },
}));
vi.mock("@/lib/api-auth", () => ({
  requireApiKey: (...args: unknown[]) => requireApiKey(...args),
}));
vi.mock("@/lib/storage", () => ({
  storage: { download: (...args: unknown[]) => download(...args) },
}));

const dialect = new PgDialect();

function call(ticketId = "t1", attachmentId = "a1") {
  return import(
    "@/app/api/v1/tickets/[id]/attachments/[attachmentId]/route"
  ).then(({ GET }) =>
    GET(
      new NextRequest(
        `http://localhost/api/v1/tickets/${ticketId}/attachments/${attachmentId}`
      ),
      { params: Promise.resolve({ id: ticketId, attachmentId }) }
    )
  );
}

beforeEach(() => {
  requireApiKey.mockReset();
  requireApiKey.mockResolvedValue({});
  download.mockReset();
  download.mockResolvedValue(Buffer.from("bytes"));
  attachmentRows = [
    {
      filename: "report.pdf",
      storageKey: "k/report.pdf",
      mimeType: "application/pdf",
    },
  ];
  wheres.length = 0;
});

describe("GET /api/v1/tickets/:id/attachments/:attachmentId", () => {
  it("serves an ASCII filename as before", async () => {
    const response = await call();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toBe(
      'attachment; filename="report.pdf"'
    );
  });

  it("serves a non-ASCII filename instead of failing with a 500", async () => {
    attachmentRows = [
      {
        filename: "Übersicht – 日本語.pdf",
        storageKey: "k/x.pdf",
        mimeType: "application/pdf",
      },
    ];

    const response = await call();

    expect(response.status).toBe(200);
    const disposition = response.headers.get("content-disposition") ?? "";
    expect(disposition).toContain('filename="_bersicht _ ___.pdf"');
    expect(disposition).toContain(
      "filename*=UTF-8''%C3%9Cbersicht%20%E2%80%93%20%E6%97%A5%E6%9C%AC%E8%AA%9E.pdf"
    );
  });

  it("looks the attachment up by its own id, so a URL stored before a merge or split keeps working", async () => {
    // docs/api.md and lib/openapi-spec.ts promise this: the :id in the path is
    // not an access boundary (any key can read any ticket) and a merge or split
    // moves the file to another ticket.
    await call("an-old-ticket-id", "a1");

    const { sql, params } = dialect.sqlToQuery(wheres[0]);
    expect(sql).toBe('"ticket_attachments"."id" = $1');
    expect(params).toEqual(["a1"]);
  });

  it("answers 404 for an unknown attachment", async () => {
    attachmentRows = [];

    const response = await call();

    expect(response.status).toBe(404);
  });

  it("answers 401 without a valid API key, before any lookup", async () => {
    requireApiKey.mockRejectedValue(
      new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 })
    );

    const response = await call();

    expect(response.status).toBe(401);
    expect(wheres).toHaveLength(0);
  });
});
