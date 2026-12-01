import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { session, user, verification } from "@/db/schema";
import type { FakeDb } from "./helpers/fake-db";

// Email change when SMTP is configured: the address must not change until the
// owner of the NEW address clicks a confirmation link, and the change must
// never leave the user with email_verified = false (Better Auth deletes an
// unverified user's password and Google link on their next magic-link
// sign-in).

const sent: { to: string; subject: string; text?: string; html: string }[] = [];
const audits: { action: string; metadata?: Record<string, unknown> }[] = [];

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
  isSmtpConfigured: async () => true,
}));
vi.mock("@/lib/email", () => ({
  enqueueEmail: async (message: (typeof sent)[number]) => {
    sent.push(message);
  },
}));
vi.mock("@/lib/audit", () => ({
  audit: async (entry: (typeof audits)[number]) => {
    audits.push(entry);
  },
}));
vi.mock("@/lib/auth", () => ({ auth: {} }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));

const HOUR = 60 * 60 * 1000;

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

function userRow(id: string, email: string) {
  return {
    id,
    email,
    name: id,
    emailVerified: true,
    role: "agent",
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

/** The confirmation token, read the way the real recipient would: from the link in the email. */
function tokenFromConfirmEmail() {
  const confirm = sent.find((m) => m.to === "new@example.com");
  const match = confirm?.text?.match(/\/confirm-email\?token=([\w-]+)/);
  if (!match) {
    throw new Error("no confirmation link was sent to the new address");
  }
  return match[1];
}

async function requestChange(email = "new@example.com") {
  const { changeEmailAction } = await import("@/app/actions/profile");
  return changeEmailAction({}, form({ email }));
}

async function confirm(token: string) {
  const { confirmEmailChangeAction } = await import(
    "@/app/actions/confirm-email"
  );
  return confirmEmailChangeAction({}, form({ token }));
}

beforeEach(async () => {
  sent.length = 0;
  audits.length = 0;
  const db = await fakeDb();
  db.reset();
  db.seed(user, [
    userRow("u1", "old@example.com"),
    userRow("u2", "taken@example.com"),
  ]);
});

describe("requesting an email change (SMTP configured)", () => {
  it("leaves the email and verified flag alone until the link is confirmed", async () => {
    const result = await requestChange();

    expect(result.error).toBeUndefined();
    expect(result.success).toMatch(/check .*new@example\.com/i);
    const [row] = (await fakeDb()).rows(user).filter((u) => u.id === "u1");
    expect(row.email).toBe("old@example.com");
    expect(row.emailVerified).toBe(true);
  });

  it("stores only a hash of the token, with the user and new address as its value", async () => {
    await requestChange();
    const token = tokenFromConfirmEmail();

    const [row] = (await fakeDb()).rows(verification);
    const hash = createHash("sha256").update(token).digest("hex");
    expect(row.identifier).toBe(`change-email:${hash}`);
    expect(JSON.stringify(row)).not.toContain(token);
    expect(JSON.parse(String(row.value))).toEqual({
      userId: "u1",
      newEmail: "new@example.com",
    });
    const lifetime = (row.expiresAt as Date).getTime() - Date.now();
    expect(lifetime).toBeGreaterThan(23 * HOUR);
    expect(lifetime).toBeLessThanOrEqual(24 * HOUR);
  });

  it("emails the confirm link to the new address and a notice, without the link, to the old one", async () => {
    await requestChange();

    expect(sent.map((m) => m.to).sort()).toEqual([
      "new@example.com",
      "old@example.com",
    ]);
    const token = tokenFromConfirmEmail();
    const notice = sent.find((m) => m.to === "old@example.com");
    expect(notice?.text).toContain("new@example.com");
    expect(notice?.text).not.toContain(token);
    expect(notice?.html).not.toContain(token);
  });

  it("rejects an invalid address without creating a token or sending mail", async () => {
    const result = await requestChange("not-an-email");

    expect(result.error).toMatch(/valid email/i);
    expect((await fakeDb()).rows(verification)).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("rejects an address another account already uses", async () => {
    const result = await requestChange("taken@example.com");

    expect(result.error).toMatch(/already in use/i);
    expect((await fakeDb()).rows(verification)).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("invalidates the user's earlier pending request", async () => {
    await requestChange("first@example.com");
    const firstConfirm = sent.find((m) => m.to === "first@example.com");
    const firstToken = firstConfirm?.text?.match(/token=([\w-]+)/)?.[1] ?? "";
    sent.length = 0;

    await requestChange("second@example.com");

    expect((await fakeDb()).rows(verification)).toHaveLength(1);
    expect((await confirm(firstToken)).error).toMatch(
      /expired|already been used/i
    );
    expect((await fakeDb()).rows(user).find((u) => u.id === "u1")?.email).toBe(
      "old@example.com"
    );
  });

  it("does not touch another user's pending request", async () => {
    (await fakeDb()).seed(verification, [
      {
        id: "v-other",
        identifier: "change-email:someone-elses-hash",
        value: JSON.stringify({ userId: "u2", newEmail: "u2-new@example.com" }),
        expiresAt: new Date(Date.now() + HOUR),
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);

    await requestChange();

    const ids = (await fakeDb()).rows(verification).map((r) => r.id);
    expect(ids).toContain("v-other");
    expect(ids).toHaveLength(2);
  });
});

describe("confirming an email change", () => {
  it("changes the email, keeps it verified, and uses the token up", async () => {
    await requestChange();
    const token = tokenFromConfirmEmail();
    sent.length = 0;

    const result = await confirm(token);

    expect(result.error).toBeUndefined();
    expect(result.success).toMatch(/new@example\.com/);
    const row = (await fakeDb()).rows(user).find((u) => u.id === "u1");
    expect(row?.email).toBe("new@example.com");
    expect(row?.emailVerified).toBe(true);
    expect((await fakeDb()).rows(verification)).toEqual([]);
  });

  it("audits profile.email_changed and notifies the old address", async () => {
    await requestChange();
    const token = tokenFromConfirmEmail();
    sent.length = 0;

    await confirm(token);

    expect(audits.map((a) => a.action)).toContain("profile.email_changed");
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe("old@example.com");
    expect(sent[0].text).toContain("new@example.com");
  });

  it("leaves the user's sessions in place", async () => {
    const db = await fakeDb();
    db.seed(session, [
      {
        id: "s1",
        userId: "u1",
        token: "tok-current",
        expiresAt: new Date(Date.now() + HOUR),
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);
    await requestChange();

    await confirm(tokenFromConfirmEmail());

    expect(db.rows(session)).toHaveLength(1);
  });

  it("refuses a token that was already used", async () => {
    await requestChange();
    const token = tokenFromConfirmEmail();
    await confirm(token);

    const second = await confirm(token);

    expect(second.error).toMatch(/expired or has already been used/i);
  });

  it("refuses an unknown token", async () => {
    const result = await confirm("never-issued");

    expect(result.error).toMatch(/expired or has already been used/i);
  });

  it("refuses an expired token and leaves the email unchanged", async () => {
    await requestChange();
    const token = tokenFromConfirmEmail();
    const db = await fakeDb();
    await db
      .update(verification)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(undefined);

    const result = await confirm(token);

    expect(result.error).toMatch(/expired or has already been used/i);
    expect(db.rows(user).find((u) => u.id === "u1")?.email).toBe(
      "old@example.com"
    );
  });

  it("re-checks that the address is still free", async () => {
    await requestChange();
    const token = tokenFromConfirmEmail();
    (await fakeDb()).seed(user, [userRow("u3", "new@example.com")]);

    const result = await confirm(token);

    expect(result.error).toMatch(/already in use/i);
    expect((await fakeDb()).rows(user).find((u) => u.id === "u1")?.email).toBe(
      "old@example.com"
    );
  });
});

describe("opening the confirmation link", () => {
  it("shows the pending address without using the token up", async () => {
    await requestChange();
    const token = tokenFromConfirmEmail();
    const { getEmailChangeRequest } = await import("@/lib/email-change");

    const pending = await getEmailChangeRequest(token);

    expect(pending?.newEmail).toBe("new@example.com");
    expect((await fakeDb()).rows(verification)).toHaveLength(1);
    expect((await fakeDb()).rows(user).find((u) => u.id === "u1")?.email).toBe(
      "old@example.com"
    );
  });

  it("returns nothing for an unknown token", async () => {
    const { getEmailChangeRequest } = await import("@/lib/email-change");

    expect(await getEmailChangeRequest("never-issued")).toBeNull();
  });
});
