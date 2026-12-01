import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkAppSecret,
  PUBLISHED_PLACEHOLDER_SECRETS,
} from "@/lib/app-secret";

// APP_SECRET signs customer links and keys the encryption of stored integration
// secrets, so a value copied from .env.example or the Dockerfile (both public)
// must never run a real instance.

const STRONG = "k3Jx9vQp2LmZ8wRtY5uN7bHc4DfGs1AeXo6VzTiU0qWy";

describe("checkAppSecret", () => {
  it.each(PUBLISHED_PLACEHOLDER_SECRETS)(
    "refuses the published placeholder %s at runtime and says how to fix it",
    (placeholder) => {
      expect(() => checkAppSecret(placeholder, { buildPhase: false })).toThrow(
        /openssl rand -base64 36/
      );
      expect(() => checkAppSecret(placeholder, { buildPhase: false })).toThrow(
        /APP_SECRET/
      );
    }
  );

  it("still refuses a placeholder that has stray whitespace around it", () => {
    expect(() =>
      checkAppSecret(` ${PUBLISHED_PLACEHOLDER_SECRETS[0]}\n`, {
        buildPhase: false,
      })
    ).toThrow(/APP_SECRET/);
  });

  it("allows the placeholder while `next build` runs, with no warning", () => {
    const warn = vi.fn();

    expect(() =>
      checkAppSecret(PUBLISHED_PLACEHOLDER_SECRETS[1], {
        buildPhase: true,
        warn,
      })
    ).not.toThrow();
    expect(warn).not.toHaveBeenCalled();
  });

  it("warns, without throwing, about a secret shorter than 32 characters", () => {
    const warn = vi.fn();

    expect(() =>
      checkAppSecret("short-but-unique-1234", { buildPhase: false, warn })
    ).not.toThrow();
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0][0]).toMatch(/shorter than 32/);
    expect(warn.mock.calls[0][0]).toMatch(/openssl rand -base64 36/);
  });

  it("accepts a normal 32+ character secret silently", () => {
    const warn = vi.fn();

    expect(() =>
      checkAppSecret(STRONG, { buildPhase: false, warn })
    ).not.toThrow();
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("lib/env.ts", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  async function loadEnv() {
    vi.resetModules();
    return import("@/lib/env");
  }

  it("refuses to load with a published placeholder as APP_SECRET", async () => {
    vi.stubEnv("APP_SECRET", PUBLISHED_PLACEHOLDER_SECRETS[0]);

    await expect(loadEnv()).rejects.toThrow(/APP_SECRET/);
  });

  it("loads the Dockerfile's build placeholder during `next build`", async () => {
    vi.stubEnv("APP_SECRET", PUBLISHED_PLACEHOLDER_SECRETS[1]);
    vi.stubEnv("NEXT_PHASE", "phase-production-build");

    const { env } = await loadEnv();

    expect(env.APP_SECRET).toBe(PUBLISHED_PLACEHOLDER_SECRETS[1]);
  });

  it("refuses the same build placeholder once the app is actually running", async () => {
    vi.stubEnv("APP_SECRET", PUBLISHED_PLACEHOLDER_SECRETS[1]);
    vi.stubEnv("NEXT_PHASE", "phase-production-server");

    await expect(loadEnv()).rejects.toThrow(/APP_SECRET/);
  });

  it("logs a loud warning for a short secret and still loads", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.stubEnv("APP_SECRET", "short-but-unique-1234");

    const { env } = await loadEnv();

    expect(env.APP_SECRET).toBe("short-but-unique-1234");
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it("loads with a normal secret", async () => {
    vi.stubEnv("APP_SECRET", STRONG);

    const { env } = await loadEnv();

    expect(env.APP_SECRET).toBe(STRONG);
  });
});
