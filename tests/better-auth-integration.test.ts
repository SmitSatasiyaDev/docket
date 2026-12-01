import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { memoryAdapter } from "better-auth/adapters/memory";
import { createAuthMiddleware } from "better-auth/api";
import { admin } from "better-auth/plugins/admin";
import { magicLink } from "better-auth/plugins/magic-link";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, describe, expect, it, vi } from "vitest";
import * as schema from "@/db/schema";
import { AUTH_BACKGROUND_TASKS } from "@/lib/auth-background";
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
      storeToken: "hashed",
      sendMagicLink: ({ token }) => {
        onMagicLink(token);
      },
    }),
  ];
}

function createTestAuth(
  onMagicLink?: (token: string) => void,
  getSettings: () => Promise<typeof ALL_ON> = async () => ALL_ON
) {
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
        enforceAuthPolicy(ctx, getSettings, async () => ({
          allowed: true,
        }))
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

describe("admin-plugin endpoints", () => {
  const PASSWORD = "password-12345";

  // An admin with a real session cookie, so a refusal can only come from the
  // policy hook: without it these calls would succeed for an admin.
  async function setUp() {
    const auth = createTestAuth();
    const ctx = await auth.$context;
    const adminUser = await auth.api.signUpEmail({
      body: { email: "admin@example.com", name: "Admin", password: PASSWORD },
    });
    await ctx.internalAdapter.updateUser(adminUser.user.id, { role: "admin" });
    const target = await auth.api.signUpEmail({
      body: { email: "agent@example.com", name: "Agent", password: PASSWORD },
    });
    const signedIn = await auth.api.signInEmail({
      body: { email: "admin@example.com", password: PASSWORD },
      returnHeaders: true,
    });
    const cookie = signedIn.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    return {
      auth,
      ctx,
      cookie,
      adminUser: adminUser.user,
      target: target.user,
    };
  }

  function adminHttp(
    auth: ReturnType<typeof createTestAuth>,
    cookie: string,
    path: string,
    body?: unknown
  ) {
    return auth.handler(
      new Request(`${BASE_URL}/api/auth/admin/${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          "content-type": "application/json",
          origin: BASE_URL,
          cookie,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    );
  }

  it("refuses an admin session's set-role, remove-user and impersonate-user over HTTP", async () => {
    const { auth, ctx, cookie, target } = await setUp();

    const setRole = await adminHttp(auth, cookie, "set-role", {
      userId: target.id,
      role: "superuser",
    });
    const removeUser = await adminHttp(auth, cookie, "remove-user", {
      userId: target.id,
    });
    const impersonate = await adminHttp(auth, cookie, "impersonate-user", {
      userId: target.id,
    });
    const listUsers = await adminHttp(auth, cookie, "list-users");

    expect([
      setRole.status,
      removeUser.status,
      impersonate.status,
      listUsers.status,
    ]).toEqual([403, 403, 403, 403]);
    const after = await ctx.internalAdapter.findUserById(target.id);
    expect(after).not.toBeNull();
    expect((after as { role?: string }).role).not.toBe("superuser");
  });

  it("still lets in-process auth.api.setUserPassword run with an admin session, as /api/users does", async () => {
    const { auth, cookie, target } = await setUp();

    await auth.api.setUserPassword({
      body: { userId: target.id, newPassword: "brand-new-password" },
      headers: new Headers({ cookie }),
    });

    const signedIn = await auth.api.signInEmail({
      body: { email: "agent@example.com", password: "brand-new-password" },
    });
    expect(signedIn.token).toBeTruthy();
  });
});

describe("magic-link tokens at rest", () => {
  it("stores a hash of the token, and verify still accepts the emailed token", async () => {
    const tokens: string[] = [];
    const auth = createTestAuth((t) => tokens.push(t));
    const ctx = await auth.$context;
    await auth.api.signUpEmail({
      body: {
        email: "staff@example.com",
        name: "Staff",
        password: "password-12345",
      },
    });

    await auth.api.signInMagicLink({
      body: { email: "staff@example.com" },
      headers: new Headers(),
    });

    const emailed = tokens[0];
    expect(emailed).toBeTruthy();
    expect(
      await ctx.internalAdapter.findVerificationValue(`magic-link:${emailed}`)
    ).toBeNull();

    const result = await auth.api.magicLinkVerify({
      query: { token: emailed },
      headers: new Headers(),
    });
    expect(result?.user.email).toBe("staff@example.com");
  });
});

describe("sign-in toggles on the completion steps", () => {
  const flags = { ...ALL_ON };
  const getFlags = async () => ({ ...flags });

  function verifyLink(token: string) {
    return new Request(
      `${BASE_URL}/api/auth/magic-link/verify?token=${token}&callbackURL=%2Fpost-auth`
    );
  }

  it("turns a magic link away with a redirect to /login while the method is off, and keeps the token", async () => {
    const tokens: string[] = [];
    const auth = createTestAuth((t) => tokens.push(t), getFlags);
    await auth.api.signUpEmail({
      body: {
        email: "staff@example.com",
        name: "Staff",
        password: "password-12345",
      },
    });
    flags.magicLinkEnabled = true;
    await auth.api.signInMagicLink({
      body: { email: "staff@example.com" },
      headers: new Headers(),
    });

    flags.magicLinkEnabled = false;
    const refused = await auth.handler(verifyLink(tokens[0]));
    expect(refused.status).toBe(302);
    expect(refused.headers.get("location")).toBe(
      "/login?error=magic_link_disabled"
    );
    expect(refused.headers.get("set-cookie")).toBeNull();

    // Never consumed, so turning the method back on makes the link work.
    flags.magicLinkEnabled = true;
    const accepted = await auth.handler(verifyLink(tokens[0]));
    expect(accepted.status).toBe(302);
    expect(accepted.headers.get("location")).toBe(`${BASE_URL}/post-auth`);
    expect(accepted.headers.get("set-cookie")).toContain("session_token");
  });

  it("turns the Google callback away with a redirect to /login while Google is off", async () => {
    const auth = createTestAuth(undefined, getFlags);
    const callback = () =>
      auth.handler(
        new Request(`${BASE_URL}/api/auth/callback/google?code=c&state=s`)
      );

    flags.googleLoginEnabled = false;
    const refused = await callback();
    expect(refused.status).toBe(302);
    expect(refused.headers.get("location")).toBe(
      "/login?error=google_disabled"
    );

    // With the toggle on, the request reaches Better Auth's own handler (which
    // rejects this made-up state), not the policy.
    flags.googleLoginEnabled = true;
    const allowed = await callback();
    expect(allowed.headers.get("location")).not.toContain("google_disabled");
  });

  it("also turns away the form-post form of the Google callback", async () => {
    const auth = createTestAuth(undefined, getFlags);
    flags.googleLoginEnabled = false;
    const refused = await auth.handler(
      new Request(`${BASE_URL}/api/auth/callback/google`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: BASE_URL,
        },
        body: "code=c&state=s",
      })
    );
    expect(refused.headers.get("location")).toBe(
      "/login?error=google_disabled"
    );
  });
});

describe("password-reset response time", () => {
  function createResetAuth(
    sendResetPassword: (data: { user: { email: string } }) => Promise<void>
  ) {
    return betterAuth({
      database: memoryAdapter({
        user: [],
        session: [],
        account: [],
        verification: [],
      }),
      secret: "test-only-secret-at-least-32-characters-long",
      baseURL: BASE_URL,
      emailAndPassword: { enabled: true, sendResetPassword },
      advanced: { backgroundTasks: AUTH_BACKGROUND_TASKS },
    });
  }

  async function withAccount(auth: ReturnType<typeof createResetAuth>) {
    await auth.api.signUpEmail({
      body: {
        email: "staff@example.com",
        name: "Staff",
        password: "password-12345",
      },
    });
  }

  it("answers an existing account before the reset email has been rendered and queued", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const delivered: string[] = [];
    const auth = createResetAuth(async ({ user }) => {
      await gate;
      delivered.push(user.email);
    });
    await withAccount(auth);

    // The sender is still blocked on `gate` here, so this only resolves if the
    // request does not wait for it.
    const response = await auth.api.requestPasswordReset({
      body: { email: "staff@example.com" },
    });

    expect(response.status).toBe(true);
    expect(delivered).toEqual([]);
    release();
    await vi.waitFor(() => expect(delivered).toEqual(["staff@example.com"]));
  });

  it("still answers, and raises no unhandled rejection, when queuing the email fails", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const auth = createResetAuth(() =>
        Promise.reject(new Error("smtp is down"))
      );
      await withAccount(auth);

      const response = await auth.api.requestPasswordReset({
        body: { email: "staff@example.com" },
      });
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(response.status).toBe(true);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      log.mockRestore();
    }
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
