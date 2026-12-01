import { getTableName } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Banning from Orbit must cut off the target's live sessions, the same way
// PATCH /api/users/[id] does — otherwise a banned user keeps working until
// their cookie expires.

const deleted: string[] = [];
const updated: string[] = [];

vi.mock("@/lib/db", () => ({
  db: {
    update: (table: unknown) => ({
      set: () => ({
        where: async () => {
          updated.push(getTableName(table as never));
        },
      }),
    }),
    delete: (table: unknown) => ({
      where: async () => {
        deleted.push(getTableName(table as never));
      },
    }),
  },
}));

vi.mock("@/lib/authz", () => ({
  requireAdmin: async () => ({
    id: "admin1",
    name: "Admin",
    email: "admin@example.com",
    role: "admin",
  }),
}));

vi.mock("@/lib/audit", () => ({ audit: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

function form(fields: Record<string, string>) {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    data.set(key, value);
  }
  return data;
}

beforeEach(() => {
  deleted.length = 0;
  updated.length = 0;
});

describe("toggleUserBanAction", () => {
  it("deletes the target user's sessions when banning", async () => {
    const { toggleUserBanAction } = await import("@/app/actions/orbit-users");
    await toggleUserBanAction(form({ userId: "u2", banned: "true" }));
    expect(updated).toEqual(["user"]);
    expect(deleted).toEqual(["session"]);
  });

  it("does not touch sessions when unbanning", async () => {
    const { toggleUserBanAction } = await import("@/app/actions/orbit-users");
    await toggleUserBanAction(form({ userId: "u2", banned: "false" }));
    expect(updated).toEqual(["user"]);
    expect(deleted).toEqual([]);
  });

  it("refuses to ban yourself", async () => {
    const { toggleUserBanAction } = await import("@/app/actions/orbit-users");
    await toggleUserBanAction(form({ userId: "admin1", banned: "true" }));
    expect(updated).toEqual([]);
    expect(deleted).toEqual([]);
  });
});
