import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { memoryAdapter } from "better-auth/adapters/memory";
import { createAuthMiddleware } from "better-auth/api";
import { admin } from "better-auth/plugins/admin";
import { magicLink } from "better-auth/plugins/magic-link";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, describe, expect, it } from "vitest";
import * as schema from "@/db/schema";
import { enforceAuthPolicy } from "@/lib/auth-policy";

// These tests run the real better-auth library (not a stub of its context), so a
// dependency upgrade that changes behaviour Docket relies on fails here rather
// than in production. lib/auth.ts can't be imported directly (its top-level
// await reads the database), so this mirrors its options with an in-memory
// adapter and the real policy hook.

const BASE_URL = "http://localhost:3000";
const ALL_ON = {
  passwordLoginEnabled: true,
  magicLinkEnabled: true,
  googleLoginEnabled: true,
};

function plugins(onMagicLink: (token: string) => void = () => undefined) {
  return [
    admin({
      impersonationSessionDuration: 3600,
      allowImpersonatingAdmins: false,
    }),
    magicLink({
      sendMagicLink: ({ token }) => {
        onMagicLink(token);
      },
    }),
  ];
}

function createTestAuth(onMagicLink?: (token: string) => void) {
  return betterAuth({
    database: memoryAdapter({
      user: [],
      session: [],
      account: [],
      verification: [],
    }),
    secret: "test-only-secret-at-least-32-characters-long",
    baseURL: BASE_URL,
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: false,
      minPasswordLength: 8,
      revokeSessionsOnPasswordReset: true,
    },
    plugins: plugins(onMagicLink),
    session: { cookieCache: { enabled: true, maxAge: 60 } },
    hooks: {
      before: createAuthMiddleware((ctx) =>
        enforceAuthPolicy(
          ctx,
          async () => ALL_ON,
          async () => ({
            allowed: true,
          })
        )
      ),
    },
  });
}

function signUpOverHttp(
  auth: ReturnType<typeof createTestAuth>,
  email: string
) {
  return auth.handler(
    new Request(`${BASE_URL}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE_URL },
      body: JSON.stringify({ email, name: "Eve", password: "password-12345" }),
    })
  );
}

describe("sign-up policy against the real library", () => {
  it("refuses sign-up that arrives over HTTP", async () => {
    const auth = createTestAuth();
    const response = await signUpOverHttp(auth, "eve@example.com");
    expect(response.status).toBe(403);
    const ctx = await auth.$context;
    expect(
      await ctx.internalAdapter.findUserByEmail("eve@example.com")
    ).toBeNull();
  });

  it("answers an HTTP sign-up for an existing email the same way, so staff emails are not revealed", async () => {
    const auth = createTestAuth();
    await auth.api.signUpEmail({
      body: {
        email: "staff@example.com",
        name: "Staff",
        password: "password-12345",
      },
    });
    const response = await signUpOverHttp(auth, "staff@example.com");
    expect(response.status).toBe(403);
  });

  it("still allows in-process signUpEmail, which carries no request", async () => {
    const auth = createTestAuth();
    const result = await auth.api.signUpEmail({
      body: {
        email: "admin@example.com",
        name: "Admin",
        password: "password-12345",
      },
    });
    expect(result.user.email).toBe("admin@example.com");
  });

  it("still allows in-process signUpEmail that forwards request headers", async () => {
    const auth = createTestAuth();
    const result = await auth.api.signUpEmail({
      headers: new Headers({ cookie: "a=b", origin: BASE_URL }),
      body: {
        email: "headers@example.com",
        name: "H",
        password: "password-12345",
      },
    });
    expect(result.user.email).toBe("headers@example.com");
  });
});

describe("magic-link sign-in for a user whose email is unverified", () => {
  async function seedUser(
    auth: ReturnType<typeof createTestAuth>,
    emailVerified: boolean
  ) {
    const ctx = await auth.$context;
    const user = await ctx.internalAdapter.createUser(
      { email: "staff@example.com", name: "Staff", emailVerified },
      { method: "admin" }
    );
    await ctx.internalAdapter.linkAccount({
      userId: user.id,
      providerId: "credential",
      accountId: user.id,
      password: "hashed-password",
    });
    const session = await ctx.internalAdapter.createSession(user.id);
    return { ctx, user, session };
  }

  async function signInWithMagicLink(
    auth: ReturnType<typeof createTestAuth>,
    tokens: string[],
    email = "staff@example.com"
  ) {
    await auth.api.signInMagicLink({
      body: { email },
      headers: new Headers(),
    });
    return auth.api.magicLinkVerify({
      query: { token: tokens[0] },
      headers: new Headers(),
    });
  }

  it("removes the password, linked accounts and old sessions, then marks the email verified", async () => {
    const tokens: string[] = [];
    const auth = createTestAuth((t) => tokens.push(t));
    const { ctx, user, session } = await seedUser(auth, false);

    await signInWithMagicLink(auth, tokens);

    expect(await ctx.internalAdapter.findAccounts(user.id)).toEqual([]);
    expect(await ctx.internalAdapter.findSession(session.token)).toBeNull();
    expect(
      (await ctx.internalAdapter.findUserById(user.id))?.emailVerified
    ).toBe(true);
  });

  it("leaves the password and sessions of a verified user alone", async () => {
    const tokens: string[] = [];
    const auth = createTestAuth((t) => tokens.push(t));
    const { ctx, user, session } = await seedUser(auth, true);

    await signInWithMagicLink(auth, tokens);

    expect(await ctx.internalAdapter.findAccounts(user.id)).toHaveLength(1);
    expect(await ctx.internalAdapter.findSession(session.token)).not.toBeNull();
  });

  // Why the profile email change must leave email_verified = true: the only
  // thing separating "keeps their password" from "loses it" is that flag. This
  // writes the same row the confirm step and the password-confirmed path write
  // (new address, verified), then signs in by magic link at the new address.
  it("keeps the password and sessions of a user whose email was changed and left verified", async () => {
    const tokens: string[] = [];
    const auth = createTestAuth((t) => tokens.push(t));
    const { ctx, user, session } = await seedUser(auth, true);
    await ctx.internalAdapter.updateUser(user.id, {
      email: "moved@example.com",
      emailVerified: true,
    });

    await signInWithMagicLink(auth, tokens, "moved@example.com");

    const accounts = await ctx.internalAdapter.findAccounts(user.id);
    expect(accounts.map((a) => a.providerId)).toEqual(["credential"]);
    expect(await ctx.internalAdapter.findSession(session.token)).not.toBeNull();
    expect(
      (await ctx.internalAdapter.findUserById(user.id))?.emailVerified
    ).toBe(true);
  });
});

describe("password-setup token (lib/password-setup-token.ts)", () => {
  it("lets POST /reset-password create the first password from a hand-inserted verification row", async () => {
    const auth = createTestAuth();
    const ctx = await auth.$context;
    const user = await ctx.internalAdapter.createUser(
      { email: "magic@example.com", name: "Magic", emailVerified: true },
      { method: "magic-link" }
    );
    expect(await ctx.internalAdapter.findCredentialAccount(user.id)).toBeNull();

    // Same row shape createPasswordSetupToken() writes straight into the table.
    await ctx.internalAdapter.createVerificationValue({
      identifier: "reset-password:setup-token",
      value: user.id,
      expiresAt: new Date(Date.now() + 60_000),
    });

    await auth.api.resetPassword({
      body: { newPassword: "brand-new-password", token: "setup-token" },
      headers: new Headers(),
    });

    expect(
      await ctx.internalAdapter.findCredentialAccount(user.id)
    ).not.toBeNull();
  });

  // What the reset-password page does in sequence: POST /reset-password, then
  // sign in with the new password so the user lands signed in.
  it("ends every existing session on reset, and the user can sign straight back in", async () => {
    const auth = createTestAuth();
    const ctx = await auth.$context;
    const created = await auth.api.signUpEmail({
      body: {
        email: "reset@example.com",
        name: "Reset",
        password: "old-password-123",
      },
    });
    const otherDevice = await ctx.internalAdapter.createSession(
      created.user.id
    );
    const thisDevice = await ctx.internalAdapter.createSession(created.user.id);
    await ctx.internalAdapter.createVerificationValue({
      identifier: "reset-password:reset-token",
      value: created.user.id,
      expiresAt: new Date(Date.now() + 60_000),
    });

    await auth.api.resetPassword({
      body: { newPassword: "new-password-456", token: "reset-token" },
      headers: new Headers(),
    });

    expect(await ctx.internalAdapter.findSession(otherDevice.token)).toBeNull();
    expect(await ctx.internalAdapter.findSession(thisDevice.token)).toBeNull();
    const signedIn = await auth.api.signInEmail({
      body: { email: "reset@example.com", password: "new-password-456" },
    });
    expect(signedIn.token).toBeTruthy();
    expect(
      await ctx.internalAdapter.findSession(signedIn.token)
    ).not.toBeNull();
  });
});

describe("db/schema/auth.ts against what Better Auth writes", () => {
  const client = postgres("postgresql://test:test@127.0.0.1:5432/test");
  afterAll(() => client.end({ timeout: 0 }));

  function drizzleAuth(tables: Record<string, unknown>) {
    return betterAuth({
      database: drizzleAdapter(drizzle(client, { schema }), {
        provider: "pg",
        schema: tables,
      }),
      secret: "test-only-secret-at-least-32-characters-long",
      baseURL: BASE_URL,
      emailAndPassword: { enabled: true },
      plugins: plugins(),
    });
  }

  it("has every table and column the adapter writes", async () => {
    const ctx = await drizzleAuth({
      user: schema.user,
      session: schema.session,
      account: schema.account,
      verification: schema.verification,
    }).$context;
    await expect(Promise.resolve(ctx.checkSchema?.())).resolves.toBeUndefined();
  });

  it("notices a missing table (so the check above is not vacuous)", async () => {
    const ctx = await drizzleAuth({
      user: schema.user,
      session: schema.session,
      account: schema.account,
    }).$context;
    await expect(Promise.resolve(ctx.checkSchema?.())).rejects.toThrow(
      /verification/
    );
  });
});
