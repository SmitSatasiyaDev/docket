import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { createAuthMiddleware } from "better-auth/api";
import { magicLink } from "better-auth/plugins/magic-link";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { enforceAuthPolicy } from "@/lib/auth-policy";
import {
  AUTH_ADVANCED_IP_OPTIONS,
  PEER_IP_HEADER,
  withTrustedClientIp,
} from "@/lib/client-ip";

// The real Better Auth library, wired like lib/auth.ts (private client-IP
// header, Docket's rate-limit storage, per-email limits in hooks.before), with
// only the database swapped for memory. lib/auth.ts itself cannot be imported
// here: its top-level await reads Postgres.

// The shared table behind checkRateLimit, replaced by a counter with the same
// contract: every call increments, refused past the limit.
const counts = new Map<string, number>();
vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: async (opts: {
    action: string;
    key: string;
    limit: number;
    windowMinutes: number;
  }) => {
    const bucket = `${opts.action}:${opts.key}`;
    const count = (counts.get(bucket) ?? 0) + 1;
    counts.set(bucket, count);
    return {
      allowed: count <= opts.limit,
      remaining: Math.max(0, opts.limit - count),
      resetInSeconds: 30,
    };
  },
}));

import { authRateLimitStorage } from "@/lib/auth-rate-limit-storage";
import { checkRateLimit } from "@/lib/rate-limit";

const BASE_URL = "http://localhost:3000";
const PASSWORD = "password-12345";
const ALL_ON = {
  passwordLoginEnabled: true,
  magicLinkEnabled: true,
  googleLoginEnabled: true,
};

let sentLinks = 0;

function createTestAuth() {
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
      minPasswordLength: 8,
      sendResetPassword: async () => undefined,
    },
    plugins: [
      magicLink({
        sendMagicLink: () => {
          sentLinks += 1;
        },
      }),
    ],
    advanced: AUTH_ADVANCED_IP_OPTIONS,
    // Off by default outside production; the point here is the limiter.
    rateLimit: { enabled: true, customStorage: authRateLimitStorage },
    hooks: {
      before: createAuthMiddleware((ctx) =>
        enforceAuthPolicy(ctx, async () => ALL_ON, checkRateLimit)
      ),
    },
  });
}

/** What app/api/auth/[...all]/route.ts does: stamp the trusted IP, then hand
 * the request to Better Auth. `proxyIp` is the address the one proxy saw;
 * `clientForwardedFor` is whatever the client put before it. */
function post(
  auth: ReturnType<typeof createTestAuth>,
  path: string,
  body: Record<string, string>,
  {
    proxyIp,
    clientForwardedFor,
    extra = {},
  }: {
    proxyIp: string;
    clientForwardedFor?: string;
    extra?: Record<string, string>;
  }
) {
  return auth.handler(
    withTrustedClientIp(
      new Request(`${BASE_URL}/api/auth${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: BASE_URL,
          // Behind a reverse proxy on the Docker network: server.mjs records
          // the proxy as the peer, and the proxy appended `proxyIp` (the
          // address it saw) to whatever the client sent.
          [PEER_IP_HEADER]: "172.18.0.2",
          "x-forwarded-for": clientForwardedFor
            ? `${clientForwardedFor}, ${proxyIp}`
            : proxyIp,
          ...extra,
        },
        body: JSON.stringify(body),
      })
    )
  );
}

beforeEach(() => {
  counts.clear();
  sentLinks = 0;
});

describe("Better Auth's per-IP limiter", () => {
  it("is not bypassed by rotating the left-most X-Forwarded-For entry", async () => {
    const auth = createTestAuth();
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) {
      const response = await post(
        auth,
        "/sign-in/email",
        { email: `guess-${i}@example.com`, password: "wrong-password" },
        { proxyIp: "203.0.113.7", clientForwardedFor: `10.0.0.${i}` }
      );
      statuses.push(response.status);
    }
    // /sign-in is 3 per 10 s per IP by default; the 4th and 5th are refused.
    expect(statuses).toEqual([401, 401, 401, 429, 429]);

    // Better Auth's own default would discard a multi-entry header and drop
    // every such request into one shared bucket, so one spoofer could lock out
    // everybody else who sends one. Keyed on the trusted address, a spoofer
    // from another address is unaffected.
    const other = await post(
      auth,
      "/sign-in/email",
      { email: "other@example.com", password: "wrong-password" },
      { proxyIp: "203.0.113.9", clientForwardedFor: "10.0.0.50" }
    );
    expect(other.status).toBe(401);
  });

  it("is not bypassed by rotating X-Forwarded-For when the port is reached directly", async () => {
    const auth = createTestAuth();
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) {
      const response = await auth.handler(
        withTrustedClientIp(
          new Request(`${BASE_URL}/api/auth/sign-in/email`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              origin: BASE_URL,
              // No proxy: the peer is the client, a public address.
              [PEER_IP_HEADER]: "203.0.113.7",
              "x-forwarded-for": `10.0.0.${i}`,
            },
            body: JSON.stringify({
              email: `guess-${i}@example.com`,
              password: "wrong-password",
            }),
          })
        )
      );
      statuses.push(response.status);
    }
    expect(statuses).toEqual([401, 401, 401, 429]);
  });

  it("is not bypassed by a client-supplied private header", async () => {
    const auth = createTestAuth();
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) {
      const response = await post(
        auth,
        "/sign-in/email",
        { email: `guess-${i}@example.com`, password: "wrong-password" },
        {
          proxyIp: "203.0.113.7",
          extra: { "x-docket-client-ip": `10.9.9.${i}` },
        }
      );
      statuses.push(response.status);
    }
    expect(statuses).toEqual([401, 401, 401, 429]);
  });

  it("still gives a different real address its own allowance", async () => {
    const auth = createTestAuth();
    for (let i = 0; i < 4; i++) {
      await post(
        auth,
        "/sign-in/email",
        { email: "a@example.com", password: "wrong-password" },
        { proxyIp: "203.0.113.7" }
      );
    }
    const other = await post(
      auth,
      "/sign-in/email",
      { email: "a@example.com", password: "wrong-password" },
      { proxyIp: "203.0.113.8" }
    );
    expect(other.status).toBe(401);
  });

  it("records the trusted address, not a spoofed one, on the session", async () => {
    const auth = createTestAuth();
    await auth.api.signUpEmail({
      body: { email: "staff@example.com", name: "Staff", password: PASSWORD },
    });
    const response = await post(
      auth,
      "/sign-in/email",
      { email: "staff@example.com", password: PASSWORD },
      { proxyIp: "203.0.113.7", clientForwardedFor: "6.6.6.6" }
    );
    expect(response.status).toBe(200);
    const { token } = (await response.json()) as { token: string };
    const ctx = await auth.$context;
    const found = await ctx.internalAdapter.findSession(token);
    expect(found?.session.ipAddress).toBe("203.0.113.7");
  });
});

describe("per-email limits over HTTP", () => {
  it("refuses the 11th password sign-in for one email even from different addresses", async () => {
    const auth = createTestAuth();
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) {
      const response = await post(
        auth,
        "/sign-in/email",
        { email: "Target@Example.com", password: "wrong-password" },
        { proxyIp: `203.0.113.${i + 10}` }
      );
      statuses.push(response.status);
    }
    expect(statuses.slice(0, 10).every((s) => s === 401)).toBe(true);
    expect(statuses[10]).toBe(429);
  });

  it("answers an unknown and a known email the same way when limited", async () => {
    const auth = createTestAuth();
    await auth.api.signUpEmail({
      body: { email: "known@example.com", name: "K", password: PASSWORD },
    });
    const messages: string[] = [];
    for (const email of ["known@example.com", "unknown@example.com"]) {
      let last: Response | undefined;
      for (let i = 0; i < 11; i++) {
        last = await post(
          auth,
          "/sign-in/email",
          { email, password: "wrong-password" },
          { proxyIp: `203.0.113.${i + 10}` }
        );
      }
      expect(last?.status).toBe(429);
      messages.push(((await last?.json()) as { message: string }).message);
    }
    expect(messages[0]).toBe(messages[1]);
    expect(messages[0]).toBe("Too many attempts. Please try again later.");
  });

  it("sends at most 5 magic links to one email per window, before any mail is queued", async () => {
    const auth = createTestAuth();
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      const response = await post(
        auth,
        "/sign-in/magic-link",
        { email: "victim@example.com" },
        { proxyIp: `203.0.113.${i + 10}` }
      );
      statuses.push(response.status);
    }
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
    expect(sentLinks).toBe(5);
  });

  it("limits password reset requests per email too", async () => {
    const auth = createTestAuth();
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      const response = await post(
        auth,
        "/request-password-reset",
        { email: "victim@example.com", redirectTo: "/reset-password" },
        { proxyIp: `203.0.113.${i + 10}` }
      );
      statuses.push(response.status);
    }
    expect(statuses.slice(0, 5).every((s) => s === 200)).toBe(true);
    expect(statuses[5]).toBe(429);
  });

  it("does not count in-process calls", async () => {
    const auth = createTestAuth();
    for (let i = 0; i < 12; i++) {
      await auth.api
        .signInEmail({
          body: { email: "inproc@example.com", password: "wrong-password" },
        })
        .catch(() => undefined);
    }
    expect(counts.size).toBe(0);
  });
});
