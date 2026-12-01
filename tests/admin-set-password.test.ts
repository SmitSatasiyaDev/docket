import { APIError } from "better-auth/api";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { session, user } from "@/db/schema";
import type { FakeDb } from "./helpers/fake-db";

// An admin setting a user's password must end that user's existing sessions: the
// usual reason to do it is a suspected takeover, and Better Auth's
// setUserPassword rewrites the hash but leaves every session alive. When the
// admin sets their OWN password, the session they are using must survive.

const setUserPassword = vi.fn();
const getSession = vi.fn();

vi.mock("@/lib/db", async () => ({
  db: (await import("./helpers/fake-db")).createFakeDb(),
}));
vi.mock("@/lib/auth", () => ({
  auth: {
    api: {
      setUserPassword: (...args: unknown[]) => setUserPassword(...args),
      getSession: (...args: unknown[]) => getSession(...args),
    },
  },
}));
vi.mock("@/lib/settings", () => ({
  getPlatformSettings: async () => ({ passwordLoginEnabled: true }),
}));
vi.mock("@/lib/audit", () => ({ audit: vi.fn() }));

const HOUR = 60 * 60 * 1000;

async function fakeDb() {
  const { db } = await import("@/lib/db");
  return db as unknown as FakeDb;
}

function userRow(id: string, role: string) {
  return {
    id,
    email: `${id}@example.com`,
    name: id,
    emailVerified: true,
    role,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

function sessionRow(id: string, userId: string) {
  return {
    id,
    userId,
    token: `tok-${id}`,
    expiresAt: new Date(Date.now() + HOUR),
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

async function setPassword(targetId: string) {
  const { PATCH } = await import("@/app/api/users/[id]/route");
  const request = new NextRequest(
    `http://localhost:3000/api/users/${targetId}`,
    {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        "x-user-id": "admin1",
        "x-user-role": "admin",
        "x-user-email": "admin1@example.com",
        "x-user-name": "admin1",
      },
      body: JSON.stringify({ password: "new-password-123" }),
    }
  );
  return PATCH(request, { params: Promise.resolve({ id: targetId }) });
}

async function sessionIds() {
  return (await fakeDb())
    .rows(session)
    .map((s) => s.id)
    .sort();
}

beforeEach(async () => {
  setUserPassword.mockReset().mockResolvedValue({ status: true });
  getSession.mockReset().mockResolvedValue({
    session: { token: "tok-admin-now" },
    user: { id: "admin1" },
  });
  const db = await fakeDb();
  db.reset();
  db.seed(user, [userRow("admin1", "admin"), userRow("agent1", "agent")]);
  db.seed(session, [
    sessionRow("agent-laptop", "agent1"),
    sessionRow("agent-phone", "agent1"),
    sessionRow("admin-now", "admin1"),
    sessionRow("admin-old", "admin1"),
  ]);
});

describe("PATCH /api/users/[id] with a password", () => {
  it("deletes every session of the user whose password was set, and no one else's", async () => {
    const response = await setPassword("agent1");

    expect(response.status).toBe(200);
    expect(setUserPassword).toHaveBeenCalledOnce();
    expect(await sessionIds()).toEqual(["admin-now", "admin-old"]);
  });

  it("keeps the admin's current session, and ends their others, when they set their own password", async () => {
    // getSession (mocked above) says the request's session token is
    // "tok-admin-now", which is the token sessionRow("admin-now") carries.
    const response = await setPassword("admin1");

    expect(response.status).toBe(200);
    expect(await sessionIds()).toEqual([
      "admin-now",
      "agent-laptop",
      "agent-phone",
    ]);
  });

  it("leaves sessions alone when Better Auth refuses to set the password", async () => {
    setUserPassword.mockRejectedValue(
      new APIError("BAD_REQUEST", { message: "Password too short" })
    );

    const response = await setPassword("agent1");

    expect(response.status).toBe(400);
    expect(await sessionIds()).toEqual([
      "admin-now",
      "admin-old",
      "agent-laptop",
      "agent-phone",
    ]);
  });
});
