import { APIError } from "better-auth/api";
import { describe, expect, it } from "vitest";
import {
  AUTH_EMAIL_LIMITS,
  type AuthRateLimiter,
  enforceAuthPolicy,
  type PolicySettings,
} from "@/lib/auth-policy";

// Better Auth's own limiter is per IP. These per-email limits are what stops a
// botnet (or a spoofed IP) guessing one account's password, or mail-bombing one
// inbox with sign-in links and resets. They apply to HTTP calls only.

const ALL_ON: PolicySettings = {
  passwordLoginEnabled: true,
  magicLinkEnabled: true,
  googleLoginEnabled: true,
};

const HTTP_REQUEST = new Request("http://localhost/api/auth/sign-in/email", {
  method: "POST",
});

/** Counts like checkRateLimit: every call increments, refuses past the limit. */
function counter() {
  const counts = new Map<string, number>();
  const calls: Parameters<AuthRateLimiter>[0][] = [];
  const limiter: AuthRateLimiter = async (opts) => {
    calls.push(opts);
    const bucket = `${opts.action}:${opts.key}`;
    const count = (counts.get(bucket) ?? 0) + 1;
    counts.set(bucket, count);
    return { allowed: count <= opts.limit };
  };
  return { calls, limiter };
}

function call(
  limiter: AuthRateLimiter,
  path: string,
  email: unknown,
  { http = true, settings = ALL_ON } = {}
) {
  return enforceAuthPolicy(
    {
      path,
      body: { email },
      request: http ? HTTP_REQUEST : undefined,
    },
    async () => settings,
    limiter
  );
}

async function tooMany(promise: Promise<unknown>) {
  const error = await promise.then(
    () => null,
    (e: unknown) => e
  );
  expect(error).toBeInstanceOf(APIError);
  expect((error as APIError).status).toBe("TOO_MANY_REQUESTS");
  return error as APIError;
}

const CASES = [
  ["/sign-in/email", AUTH_EMAIL_LIMITS.signIn],
  ["/sign-in/magic-link", AUTH_EMAIL_LIMITS.magicLink],
  ["/request-password-reset", AUTH_EMAIL_LIMITS.passwordReset],
] as const;

describe("limits", () => {
  it("are at least as strict as the figures the brief asks for", () => {
    expect(AUTH_EMAIL_LIMITS.signIn).toEqual({ limit: 10, windowMinutes: 15 });
    expect(AUTH_EMAIL_LIMITS.magicLink).toEqual({
      limit: 5,
      windowMinutes: 15,
    });
    expect(AUTH_EMAIL_LIMITS.passwordReset).toEqual({
      limit: 5,
      windowMinutes: 15,
    });
  });
});

describe.each(CASES)("%s per-email limit", (path, { limit }) => {
  it("allows up to the limit, then refuses with 429", async () => {
    const { limiter } = counter();
    for (let i = 0; i < limit; i++) {
      await expect(
        call(limiter, path, "a@example.com")
      ).resolves.toBeUndefined();
    }
    await tooMany(call(limiter, path, "a@example.com"));
  });

  it("counts an address once however it is written", async () => {
    const { limiter } = counter();
    const spellings = ["a@example.com", "  A@Example.COM ", "A@EXAMPLE.com"];
    for (let i = 0; i < limit; i++) {
      await call(limiter, path, spellings[i % spellings.length]);
    }
    await tooMany(call(limiter, path, " a@EXAMPLE.com"));
  });

  it("keeps each address in its own bucket", async () => {
    const { limiter } = counter();
    for (let i = 0; i < limit; i++) {
      await call(limiter, path, "a@example.com");
    }
    await expect(call(limiter, path, "b@example.com")).resolves.toBeUndefined();
  });

  it("does not limit in-process calls (no ctx.request)", async () => {
    const { calls, limiter } = counter();
    for (let i = 0; i < limit + 3; i++) {
      await call(limiter, path, "a@example.com", { http: false });
    }
    expect(calls).toHaveLength(0);
  });

  it("returns the same error whether or not the account exists", async () => {
    // The hook never looks the account up, so it cannot tell the two apart.
    const known = counter();
    const unknown = counter();
    for (let i = 0; i < limit; i++) {
      await call(known.limiter, path, "staff@example.com");
      await call(unknown.limiter, path, "nobody@example.com");
    }
    const a = await tooMany(call(known.limiter, path, "staff@example.com"));
    const b = await tooMany(call(unknown.limiter, path, "nobody@example.com"));
    expect(a.body?.message).toBe(b.body?.message);
    expect(a.body?.message).toBe("Too many attempts. Please try again later.");
  });

  it("uses the configured window", async () => {
    const { calls, limiter } = counter();
    await call(limiter, path, "a@example.com");
    expect(calls[0]).toMatchObject({
      key: "a@example.com",
      limit,
      windowMinutes: 15,
    });
  });
});

describe("what is not limited", () => {
  it("ignores other paths", async () => {
    const { calls, limiter } = counter();
    await call(limiter, "/get-session", "a@example.com");
    await call(limiter, "/reset-password", "a@example.com");
    await call(limiter, "/sign-in/social", "a@example.com");
    expect(calls).toHaveLength(0);
  });

  it("leaves a missing, blank or non-string email to the endpoint's own validation", async () => {
    const { calls, limiter } = counter();
    for (const email of [undefined, "", "   ", 42, null, { a: 1 }]) {
      await call(limiter, "/sign-in/email", email);
    }
    await expect(
      enforceAuthPolicy(
        { path: "/sign-in/email", request: HTTP_REQUEST },
        async () => ALL_ON,
        limiter
      )
    ).resolves.toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it("does not count a request refused because the method is disabled", async () => {
    const { calls, limiter } = counter();
    await expect(
      call(limiter, "/sign-in/email", "a@example.com", {
        settings: { ...ALL_ON, passwordLoginEnabled: false },
      })
    ).rejects.toMatchObject({ status: "FORBIDDEN" });
    expect(calls).toHaveLength(0);
  });
});
