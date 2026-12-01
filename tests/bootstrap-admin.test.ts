import { beforeEach, describe, expect, it, vi } from "vitest";
import { user } from "@/db/schema";
import type { FakeDb } from "./helpers/fake-db";

// Better Auth looks users up by lower-cased email, so a row written with capitals
// by `pnpm create:admin` or `pnpm make:admin` can never be signed into. These
// entry points must normalize (trim + lower-case) before they read or write.

const signUpEmail = vi.fn();

vi.mock("@/lib/db", async () => ({
  db: (await import("./helpers/fake-db")).createFakeDb(),
}));
vi.mock("@/lib/auth", () => ({
  auth: { api: { signUpEmail: (...args: unknown[]) => signUpEmail(...args) } },
}));

async function fakeDb() {
  const { db } = await import("@/lib/db");
  return db as unknown as FakeDb;
}

function userRow(email: string, role = "user") {
  return {
    id: `id-${email}`,
    email,
    name: "Someone",
    emailVerified: true,
    role,
    banned: false,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

beforeEach(async () => {
  (await fakeDb()).reset();
  signUpEmail.mockReset();
});

describe("createAdminUser", () => {
  it("stores a magic-link-only admin under the lower-cased, trimmed email", async () => {
    const { createAdminUser } = await import("@/lib/bootstrap-admin");

    const created = await createAdminUser({
      email: "  Admin@Example.COM ",
      name: "Admin",
    });

    expect(created.email).toBe("admin@example.com");
    expect((await fakeDb()).rows(user).map((r) => r.email)).toEqual([
      "admin@example.com",
    ]);
  });

  it("signs a password admin up under the lower-cased email", async () => {
    const db = await fakeDb();
    signUpEmail.mockImplementation(
      async ({ body }: { body: { email: string } }) => {
        db.seed(user, [userRow(body.email, "user")]);
        return { user: { id: `id-${body.email}` } };
      }
    );
    const { createAdminUser } = await import("@/lib/bootstrap-admin");

    await createAdminUser({
      email: "Admin@Example.com",
      name: "Admin",
      password: "a-strong-password",
    });

    expect(signUpEmail).toHaveBeenCalledWith({
      body: {
        email: "admin@example.com",
        name: "Admin",
        password: "a-strong-password",
      },
    });
    expect(db.rows(user)[0]).toMatchObject({
      email: "admin@example.com",
      role: "admin",
    });
  });

  it("finds an existing user whatever the case of the email it was given", async () => {
    (await fakeDb()).seed(user, [userRow("admin@example.com")]);
    const { AdminCreationError, createAdminUser } = await import(
      "@/lib/bootstrap-admin"
    );

    await expect(
      createAdminUser({ email: "ADMIN@example.com", name: "Admin" })
    ).rejects.toBeInstanceOf(AdminCreationError);
    expect(await fakeDb().then((db) => db.rows(user))).toHaveLength(1);
  });
});

describe("promoteToAdmin", () => {
  it("promotes the user whose email differs from the argument only in case", async () => {
    const db = await fakeDb();
    db.seed(user, [userRow("agent@example.com", "agent")]);
    const { promoteToAdmin } = await import("@/lib/bootstrap-admin");

    const promoted = await promoteToAdmin("  Agent@Example.com ");

    expect(promoted).toMatchObject({
      email: "agent@example.com",
      role: "admin",
    });
    expect(db.rows(user)[0]?.role).toBe("admin");
  });

  it("returns null when no such user exists", async () => {
    const { promoteToAdmin } = await import("@/lib/bootstrap-admin");

    expect(await promoteToAdmin("nobody@example.com")).toBeNull();
  });
});
