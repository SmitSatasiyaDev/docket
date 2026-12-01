import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";

// Every /api/admin/* route is admin-only. proxy.ts enforces that for the whole
// prefix, but the handlers also check for themselves (defence in depth: a
// matcher edit or a route moved out from under the prefix must not expose
// them). These GET handlers were the ones that relied on the proxy alone.
//
// A handler reached without proxy-set identity headers, or with an agent's,
// must answer 403 before it reads anything. The database below fails on any
// use, which proves "before it reads anything".

const untouchable = (): never => {
  throw new Error(
    "the database was used by a handler that should have refused"
  );
};

vi.mock("@/lib/db", () => ({
  db: new Proxy({}, { get: untouchable }),
  dbClient: {},
}));
vi.mock("@/lib/audit", () => ({ audit: vi.fn() }));
// lib/authz.ts imports the Better Auth instance; the header-based guards under
// test never use it.
vi.mock("@/lib/auth", () => ({ auth: { api: {} } }));

const ROUTES = [
  "categories",
  "custom-fields",
  "priorities",
  "statuses",
  "email-templates",
  "integration-settings",
  "settings",
] as const;

function request(headers: Record<string, string> = {}) {
  return new NextRequest("http://localhost/api/admin/x", { headers });
}

async function load(route: (typeof ROUTES)[number]) {
  return (await import(`@/app/api/admin/${route}/route`)) as {
    GET: (request: NextRequest) => Promise<Response>;
  };
}

describe.each(ROUTES)("GET /api/admin/%s", (route) => {
  it("refuses a request with no session identity", async () => {
    const { GET } = await load(route);

    const response = await GET(request());

    expect(response.status).toBe(403);
  });

  it("refuses an agent", async () => {
    const { GET } = await load(route);

    const response = await GET(
      request({ "x-user-id": "u1", "x-user-role": "agent" })
    );

    expect(response.status).toBe(403);
  });
});
