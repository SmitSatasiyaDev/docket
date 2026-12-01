import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { account, user, verification } from "@/db/schema";
import type { FakeDb } from "./helpers/fake-db";

// "Set a password" on the profile page mints a token that Better Auth's
// /reset-password turns into the account's first password. Anyone holding a
// session (a stolen cookie, an old logged-in laptop) could use it to add a
// password they know, so it is refused when the account already has one and
// when the session is not fresh.

const HOUR = 60 * 60 * 1000;
let sessionCreatedAt = new Date();

const testAuth = betterAuth({
  database: memoryAdapter({
    user: [],
    session: [],
    account: [],
    verification: [],
  }),
  secret: "test-only-secret-at-least-32-characters-long",
  baseURL: "http://localhost:3000",
  emailAndPassword: { enabled: true },
});

vi.mock("@/lib/db", async () => ({
  db: (await import("./helpers/fake-db")).createFakeDb(),
}));
vi.mock("@/lib/authz", () => ({
  requireSession: async () => ({
    user: { id: "u1", email: "agent@example.com" },
    session: { token: "tok-current", createdAt: sessionCreatedAt },
  }),
}));
vi.mock("@/lib/auth", () => ({ auth: testAuth }));
vi.mock("@/lib/integration-settings", () => ({
  isSmtpConfigured: async () => true,
}));
vi.mock("@/lib/email", () => ({ enqueueEmail: vi.fn() }));
vi.mock("@/lib/audit", () => ({ audit: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT:${url}`);
  },
}));

async function fakeDb() {
  const { db } = await import("@/lib/db");
  return db as unknown as FakeDb;
}

async function requestSetup() {
  const { requestPasswordSetupAction } = await import("@/app/actions/profile");
  return requestPasswordSetupAction({}, new FormData());
}

beforeEach(async () => {
  sessionCreatedAt = new Date();
  const db = await fakeDb();
  db.reset();
  db.seed(user, [
    {
      id: "u1",
      email: "agent@example.com",
      name: "Agent",
      emailVerified: true,
      role: "agent",
      createdAt: new Date(),
      updatedAt: new Date(),
    },
  ]);
});

describe("requestPasswordSetupAction", () => {
  it("sends a user with no password and a fresh session to the setup form", async () => {
    const db = await fakeDb();
    db.seed(account, [
      {
        id: "a1",
        userId: "u1",
        accountId: "google-sub",
        providerId: "google",
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);

    const attempt = requestSetup();

    await expect(attempt).rejects.toThrow(/^REDIRECT:\/reset-password\?token=/);
    const [row] = db.rows(verification);
    expect(String(row.identifier)).toMatch(/^reset-password:/);
    expect(row.value).toBe("u1");
  });

  it("refuses when the account already has a password, and mints no token", async () => {
    const db = await fakeDb();
    db.seed(account, [
      {
        id: "a1",
        userId: "u1",
        accountId: "u1",
        providerId: "credential",
        password: "hash",
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);

    const result = await requestSetup();

    expect(result.error).toMatch(/already has a password/i);
    expect(db.rows(verification)).toEqual([]);
  });

  it("refuses a session older than the fresh window, asks for a new sign-in, and mints no token", async () => {
    sessionCreatedAt = new Date(Date.now() - 25 * HOUR);

    const result = await requestSetup();

    expect(result.error).toMatch(/sign in again/i);
    expect(result.reauth).toBe(true);
    expect((await fakeDb()).rows(verification)).toEqual([]);
  });

  it("accepts a session just inside the fresh window", async () => {
    sessionCreatedAt = new Date(Date.now() - 23 * HOUR);

    await expect(requestSetup()).rejects.toThrow(/^REDIRECT:/);
  });

  it("checks for an existing password before it checks freshness", async () => {
    sessionCreatedAt = new Date(Date.now() - 25 * HOUR);
    (await fakeDb()).seed(account, [
      {
        id: "a1",
        userId: "u1",
        accountId: "u1",
        providerId: "credential",
        password: "hash",
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);

    const result = await requestSetup();

    expect(result.error).toMatch(/already has a password/i);
    expect(result.reauth).toBeUndefined();
  });
});
