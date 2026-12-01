import { APIError } from "better-auth/api";
import { describe, expect, it, vi } from "vitest";
import { enforceAuthPolicy, type PolicySettings } from "@/lib/auth-policy";

// lib/auth.ts registers this as hooks.before. It runs for HTTP requests and for
// in-process auth.api.* calls alike; only HTTP calls carry ctx.request.

const ALL_ON: PolicySettings = {
  passwordLoginEnabled: true,
  magicLinkEnabled: true,
  googleLoginEnabled: true,
};

// The per-email limits have their own file (auth-email-rate-limit.test.ts);
// here the limiter never refuses.
const NO_LIMIT = async () => ({ allowed: true });

const HTTP_REQUEST = new Request("http://localhost/api/auth/sign-up/email", {
  method: "POST",
});

function settings(overrides: Partial<PolicySettings> = {}) {
  return vi.fn(async () => ({ ...ALL_ON, ...overrides }));
}

async function run(
  ctx: { path: string; params?: Record<string, string>; request?: Request },
  getSettings = settings()
) {
  return {
    result: await enforceAuthPolicy(ctx, getSettings, NO_LIMIT),
    getSettings,
  };
}

async function forbidden(promise: Promise<unknown>) {
  const error = await promise.then(
    () => null,
    (e: unknown) => e
  );
  expect(error).toBeInstanceOf(APIError);
  expect((error as APIError).status).toBe("FORBIDDEN");
  return error as APIError;
}

describe("sign-up", () => {
  it("rejects /sign-up/email over HTTP even when password login is on", async () => {
    const getSettings = settings();
    await forbidden(
      enforceAuthPolicy(
        { path: "/sign-up/email", request: HTTP_REQUEST },
        getSettings,
        NO_LIMIT
      )
    );
  });

  it("rejects /sign-up/email over HTTP without reading platform settings", async () => {
    const getSettings = settings();
    await forbidden(
      enforceAuthPolicy(
        { path: "/sign-up/email", request: HTTP_REQUEST },
        getSettings,
        NO_LIMIT
      )
    );
    expect(getSettings).not.toHaveBeenCalled();
  });

  it("allows the in-process call (no request) used by bootstrap and scripts", async () => {
    const { result, getSettings } = await run({ path: "/sign-up/email" });
    expect(result).toBeUndefined();
    expect(getSettings).not.toHaveBeenCalled();
  });

  it("allows an in-process call that has headers but no request", async () => {
    // auth.api.signUpEmail({ headers, body }) never sets ctx.request.
    const { result } = await run({
      path: "/sign-up/email",
      request: undefined,
    });
    expect(result).toBeUndefined();
  });
});

describe("sign-in method toggles", () => {
  it("lets unrelated paths through without reading settings", async () => {
    const { result, getSettings } = await run({ path: "/get-session" });
    expect(result).toBeUndefined();
    expect(getSettings).not.toHaveBeenCalled();
  });

  it("allows every method when all toggles are on", async () => {
    for (const path of [
      "/sign-in/email",
      "/sign-in/magic-link",
      "/sign-in/social",
      "/request-password-reset",
      "/reset-password",
    ]) {
      const { result } = await run({ path });
      expect(result).toBeUndefined();
    }
  });

  it("blocks password sign-in when passwordLoginEnabled is off", async () => {
    const error = await forbidden(
      run({ path: "/sign-in/email" }, settings({ passwordLoginEnabled: false }))
    );
    expect(error.body?.message).toBe("Password sign-in is disabled.");
  });

  it("blocks magic link when magicLinkEnabled is off", async () => {
    const error = await forbidden(
      run(
        { path: "/sign-in/magic-link" },
        settings({ magicLinkEnabled: false })
      )
    );
    expect(error.body?.message).toBe("Magic link sign-in is disabled.");
  });

  it("blocks social sign-in when googleLoginEnabled is off", async () => {
    const error = await forbidden(
      run({ path: "/sign-in/social" }, settings({ googleLoginEnabled: false }))
    );
    expect(error.body?.message).toBe("Google sign-in is disabled.");
  });

  it("blocks both reset endpoints when passwordLoginEnabled is off", async () => {
    for (const path of ["/request-password-reset", "/reset-password"]) {
      const error = await forbidden(
        run({ path }, settings({ passwordLoginEnabled: false }))
      );
      expect(error.body?.message).toBe("Password sign-in is disabled.");
    }
  });

  it("does not let one toggle gate a different method", async () => {
    const { result } = await run(
      { path: "/sign-in/magic-link" },
      settings({ passwordLoginEnabled: false, googleLoginEnabled: false })
    );
    expect(result).toBeUndefined();
  });
});

async function redirected(promise: Promise<unknown>) {
  const error = await promise.then(
    () => null,
    (e: unknown) => e
  );
  expect(error).toBeInstanceOf(APIError);
  expect((error as APIError).status).toBe("FOUND");
  return new Headers((error as APIError).headers).get("location");
}

describe("admin-plugin endpoints", () => {
  it("refuses every /admin/ path over HTTP, without reading settings", async () => {
    for (const path of [
      "/admin/set-role",
      "/admin/remove-user",
      "/admin/impersonate-user",
      "/admin/list-users",
      "/admin/set-user-password",
    ]) {
      const getSettings = settings();
      await forbidden(
        enforceAuthPolicy(
          { path, request: HTTP_REQUEST },
          getSettings,
          NO_LIMIT
        )
      );
      expect(getSettings).not.toHaveBeenCalled();
    }
  });

  it("allows the same paths in-process, where there is no request", async () => {
    const { result } = await run({ path: "/admin/set-user-password" });
    expect(result).toBeUndefined();
  });

  it("does not treat a path that merely contains 'admin' as an admin-plugin path", async () => {
    const { result } = await run({
      path: "/get-session/admin/x",
      request: HTTP_REQUEST,
    });
    expect(result).toBeUndefined();
  });
});

describe("sign-in completion steps follow the same toggles", () => {
  it("sends a disabled magic-link verify back to /login with a reason", async () => {
    const location = await redirected(
      run({ path: "/magic-link/verify" }, settings({ magicLinkEnabled: false }))
    );
    expect(location).toBe("/login?error=magic_link_disabled");
  });

  it("lets magic-link verify through when the method is on", async () => {
    const { result } = await run({ path: "/magic-link/verify" });
    expect(result).toBeUndefined();
  });

  it("sends a disabled Google callback back to /login with a reason", async () => {
    const location = await redirected(
      run(
        { path: "/callback/:id", params: { id: "google" } },
        settings({ googleLoginEnabled: false })
      )
    );
    expect(location).toBe("/login?error=google_disabled");
  });

  it("applies to the Google callback over HTTP too", async () => {
    const location = await redirected(
      run(
        {
          path: "/callback/:id",
          params: { id: "google" },
          request: HTTP_REQUEST,
        },
        settings({ googleLoginEnabled: false })
      )
    );
    expect(location).toBe("/login?error=google_disabled");
  });

  it("lets the Google callback through when Google is on", async () => {
    const { result } = await run({
      path: "/callback/:id",
      params: { id: "google" },
    });
    expect(result).toBeUndefined();
  });

  it("does not gate a callback for another provider on the Google toggle", async () => {
    const { result } = await run(
      { path: "/callback/:id", params: { id: "github" } },
      settings({ googleLoginEnabled: false })
    );
    expect(result).toBeUndefined();
  });

  it("does not let the magic-link toggle gate the Google callback", async () => {
    const { result } = await run(
      { path: "/callback/:id", params: { id: "google" } },
      settings({ magicLinkEnabled: false })
    );
    expect(result).toBeUndefined();
  });
});
