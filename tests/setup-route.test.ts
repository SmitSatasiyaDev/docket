import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { user } from "@/db/schema";
import type { FakeDb } from "./helpers/fake-db";

// POST /api/setup is unauthenticated and self-disabling: it must create at most
// one admin, however many requests arrive together on a fresh install. The real
// lib/setup.ts runs here (the lock and the admin check); only the database, the
// admin creation and the seeding are stand-ins.

const createAdminUser = vi.fn();
const seedDefaults = vi.fn();

vi.mock("@/lib/db", async () => {
  const { createFakeDb } = await import("./helpers/fake-db");
  const { createFakeLockClient: lockClient } = await import(
    "./helpers/fake-lock-client"
  );
  const db = createFakeDb();
  // The route's last step upserts platform_settings; the fake does not model
  // onConflictDoUpdate, so that one chain is stubbed.
  const fake = Object.assign(db, {
    insert: () => ({
      values: () => ({ onConflictDoUpdate: async () => undefined }),
    }),
  });
  return { db: fake, dbClient: lockClient().client };
});
vi.mock("@/lib/bootstrap-admin", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/bootstrap-admin")>()),
  createAdminUser: (...args: unknown[]) => createAdminUser(...args),
}));
vi.mock("@/lib/seed-defaults", () => ({
  seedDefaults: () => seedDefaults(),
}));

async function fakeDb() {
  const { db } = await import("@/lib/db");
  return db as unknown as FakeDb;
}

function post(email = "Admin@Example.com") {
  return new NextRequest("http://localhost/api/setup", {
    method: "POST",
    body: JSON.stringify({
      name: "Admin",
      email,
      password: "a-strong-password",
    }),
  });
}

function adminRow() {
  return {
    id: "a1",
    email: "admin@example.com",
    name: "Admin",
    emailVerified: true,
    role: "admin",
    banned: false,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

beforeEach(async () => {
  (await fakeDb()).reset();
  createAdminUser.mockReset();
  seedDefaults.mockReset();
});

describe("POST /api/setup", () => {
  it("creates the admin on a fresh install", async () => {
    const { POST } = await import("@/app/api/setup/route");

    const response = await POST(post());

    expect(response.status).toBe(200);
    expect(createAdminUser).toHaveBeenCalledTimes(1);
    expect(createAdminUser).toHaveBeenCalledWith({
      name: "Admin",
      email: "admin@example.com",
      password: "a-strong-password",
    });
    expect(seedDefaults).toHaveBeenCalledTimes(1);
  });

  it("refuses with 403 once an admin exists, without creating another", async () => {
    (await fakeDb()).seed(user, [adminRow()]);
    const { POST } = await import("@/app/api/setup/route");

    const response = await POST(post());

    expect(response.status).toBe(403);
    expect(createAdminUser).not.toHaveBeenCalled();
  });

  it("re-checks for an admin after taking the lock, so a request that passed the first check late still creates none", async () => {
    const db = await fakeDb();
    // The admin appears while this request is between its first check and the
    // lock: the first check sees none, the check under the lock sees one.
    const realSelect = db.select.bind(db);
    let calls = 0;
    vi.spyOn(db, "select").mockImplementation(((...args: unknown[]) => {
      calls += 1;
      if (calls === 2) {
        db.seed(user, [adminRow()]);
      }
      return (realSelect as (...a: unknown[]) => unknown)(...args);
    }) as typeof db.select);
    const { POST } = await import("@/app/api/setup/route");

    const response = await POST(post());

    expect(response.status).toBe(403);
    expect(createAdminUser).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it("creates exactly one admin when several requests arrive together", async () => {
    const db = await fakeDb();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    createAdminUser.mockImplementation(async () => {
      await gate;
      db.seed(user, [adminRow()]);
    });
    const { POST } = await import("@/app/api/setup/route");

    const first = POST(post());
    await new Promise((resolve) => setTimeout(resolve, 0));
    const concurrent = await Promise.all([POST(post()), POST(post())]);
    release();
    const winner = await first;
    const afterwards = await POST(post());

    expect(winner.status).toBe(200);
    expect(concurrent.map((r) => r.status)).toEqual([409, 409]);
    expect(afterwards.status).toBe(403);
    expect(createAdminUser).toHaveBeenCalledTimes(1);
  });

  it("answers 400 with the message when admin creation is refused", async () => {
    const { AdminCreationError } = await import("@/lib/bootstrap-admin");
    createAdminUser.mockRejectedValue(new AdminCreationError("already exists"));
    const { POST } = await import("@/app/api/setup/route");

    const response = await POST(post());

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "already exists" });
  });

  it("frees the lock when creation fails, so the operator can retry", async () => {
    const { AdminCreationError } = await import("@/lib/bootstrap-admin");
    createAdminUser.mockRejectedValueOnce(new AdminCreationError("nope"));
    const { POST } = await import("@/app/api/setup/route");

    await POST(post());
    const retry = await POST(post());

    expect(retry.status).toBe(200);
  });
});
