import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { account, user, verification } from "@/db/schema";
import type { FakeDb } from "./helpers/fake-db";

// Email change when SMTP is NOT configured: there is no inbox to prove, so the
// user proves who they are with their current password instead. The password
// check runs through the real Better Auth (auth.api.verifyPassword with a real
// session cookie), not a stand-in.

const sent: unknown[] = [];
const audits: { action: string; metadata?: Record<string, unknown> }[] = [];
let requestHeaders = new Headers();

const testAuth = betterAuth({
  database: memoryAdapter({
    user: [],
    session: [],
    account: [],
    verification: [],
  }),
  secret: "test-only-secret-at-least-32-characters-long",
  baseURL: "http://localhost:3000",
  emailAndPassword: { enabled: true, minPasswordLength: 8 },
});

vi.mock("@/lib/db", async () => ({
  db: (await import("./helpers/fake-db")).createFakeDb(),
}));
vi.mock("@/lib/authz", () => ({
  requireSession: async () => ({
    user: { id: "u1", email: "old@example.com" },
    session: { token: "tok-current", createdAt: new Date() },
  }),
}));
vi.mock("@/lib/integration-settings", () => ({
  isSmtpConfigured: async () => false,
}));
vi.mock("@/lib/email", () => ({
  enqueueEmail: async (message: unknown) => {
    sent.push(message);
  },
}));
vi.mock("@/lib/audit", () => ({
  audit: async (entry: (typeof audits)[number]) => {
    audits.push(entry);
  },
}));
vi.mock("@/lib/auth", () => ({ auth: testAuth }));
// The shared Postgres counter, replaced by one with the same contract: every
// call increments, refused past the limit.
const limitCounts = new Map<string, number>();
const limitCalls: { action: string; key: string }[] = [];
vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: async (opts: {
    action: string;
    key: string;
    limit: number;
  }) => {
    limitCalls.push({ action: opts.action, key: opts.key });
    const bucket = `${opts.action}:${opts.key}`;
    const count = (limitCounts.get(bucket) ?? 0) + 1;
    limitCounts.set(bucket, count);
    return { allowed: count <= opts.limit };
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => requestHeaders }));

const PASSWORD = "correct-horse-battery";
let libraryUsers = 0;

async function fakeDb() {
  const { db } = await import("@/lib/db");
  return db as unknown as FakeDb;
}

function form(fields: Record<string, string>) {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    data.set(key, value);
  }
  return data;
}

/** Creates the user in the real library, signs them in, and mirrors the rows
 * into the fake Drizzle db under the id the action's mocked session uses. */
async function seedUser({ withPassword }: { withPassword: boolean }) {
  const db = await fakeDb();
  const ctx = await testAuth.$context;
  db.reset();
  db.seed(user, [
    {
      id: "u1",
      email: "old@example.com",
      name: "Old",
      emailVerified: true,
      role: "agent",
      createdAt: new Date(),
      updatedAt: new Date(),
    },
    {
      id: "u2",
      email: "taken@example.com",
      name: "Taken",
      emailVerified: true,
      role: "agent",
      createdAt: new Date(),
      updatedAt: new Date(),
    },
  ]);

  // The library's own copy of the user (its ids are its own), signed in.
  libraryUsers += 1;
  const libraryEmail = `library-user-${libraryUsers}@example.com`;
  const created = await testAuth.api.signUpEmail({
    body: { email: libraryEmail, name: "Old", password: PASSWORD },
  });
  const signedIn = await testAuth.api.signInEmail({
    body: { email: libraryEmail, password: PASSWORD },
    returnHeaders: true,
  });
  requestHeaders = new Headers({
    cookie: signedIn.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; "),
  });

  if (withPassword) {
    const credential = await ctx.internalAdapter.findCredentialAccount(
      created.user.id
    );
    db.seed(account, [
      {
        id: "a1",
        userId: "u1",
        accountId: "u1",
        providerId: "credential",
        password: credential?.password,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);
  } else {
    // Google/magic-link-only user: a linked account, but no credential row.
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
  }
}

async function change(fields: Record<string, string>) {
  const { changeEmailAction } = await import("@/app/actions/profile");
  return changeEmailAction({}, form(fields));
}

async function emailOf(id: string) {
  return (await fakeDb()).rows(user).find((u) => u.id === id);
}

beforeEach(() => {
  sent.length = 0;
  audits.length = 0;
  limitCounts.clear();
  limitCalls.length = 0;
});

describe("email change with the current password (SMTP not configured)", () => {
  it("changes the email at once and keeps it verified when the password is right", async () => {
    await seedUser({ withPassword: true });

    const result = await change({
      email: "New@Example.com",
      currentPassword: PASSWORD,
    });

    expect(result.error).toBeUndefined();
    expect(result.success).toMatch(/email updated/i);
    const row = await emailOf("u1");
    expect(row?.email).toBe("new@example.com");
    expect(row?.emailVerified).toBe(true);
    expect(audits.map((a) => a.action)).toContain("profile.email_changed");
    expect((await fakeDb()).rows(verification)).toEqual([]);
  });

  it("rejects a wrong password and changes nothing", async () => {
    await seedUser({ withPassword: true });

    const result = await change({
      email: "new@example.com",
      currentPassword: "not-the-password",
    });

    expect(result.error).toMatch(/incorrect/i);
    expect((await emailOf("u1"))?.email).toBe("old@example.com");
    expect(audits).toEqual([]);
  });

  it("asks for the password when none is given", async () => {
    await seedUser({ withPassword: true });

    const result = await change({ email: "new@example.com" });

    expect(result.error).toMatch(/current password/i);
    expect((await emailOf("u1"))?.email).toBe("old@example.com");
  });

  it("tells a user with no password to set one first or ask an admin", async () => {
    await seedUser({ withPassword: false });

    const result = await change({
      email: "new@example.com",
      currentPassword: PASSWORD,
    });

    expect(result.error).toMatch(/set a password first/i);
    expect(result.error).toMatch(/admin/i);
    expect((await emailOf("u1"))?.email).toBe("old@example.com");
  });

  it("still refuses an address another account uses", async () => {
    await seedUser({ withPassword: true });

    const result = await change({
      email: "taken@example.com",
      currentPassword: PASSWORD,
    });

    expect(result.error).toMatch(/already in use/i);
    expect((await emailOf("u1"))?.email).toBe("old@example.com");
  });

  it("sends no email and creates no token", async () => {
    await seedUser({ withPassword: true });

    await change({ email: "new@example.com", currentPassword: PASSWORD });

    expect(sent).toEqual([]);
  });
});

describe("password guessing through the email-change form", () => {
  // auth.api.verifyPassword is called in-process, so Better Auth's own limiter
  // and the per-email hook never see it; this is the only brake on it.
  it("refuses the 6th attempt in a window, even with the right password", async () => {
    await seedUser({ withPassword: true });

    for (let i = 0; i < 5; i++) {
      const wrong = await change({
        email: "new@example.com",
        currentPassword: "not-the-password",
      });
      expect(wrong.error).toMatch(/incorrect/i);
    }
    const sixth = await change({
      email: "new@example.com",
      currentPassword: PASSWORD,
    });

    expect(sixth.error).toMatch(/too many attempts/i);
    expect(sixth.success).toBeUndefined();
    expect((await emailOf("u1"))?.email).toBe("old@example.com");
    expect(audits).toEqual([]);
  });

  it("counts per user", async () => {
    await seedUser({ withPassword: true });

    await change({ email: "new@example.com", currentPassword: "nope" });

    expect(limitCalls).toEqual([
      { action: "email_change_password", key: "u1" },
    ]);
  });

  it("does not count a form submitted without a password", async () => {
    await seedUser({ withPassword: true });

    await change({ email: "new@example.com" });

    expect(limitCalls).toEqual([]);
  });
});
