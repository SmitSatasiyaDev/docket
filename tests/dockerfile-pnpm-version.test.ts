import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");

// The Dockerfile installs pnpm from npm with `ARG PNPM_VERSION`, and
// package.json's `packageManager` names the version pnpm expects. If they
// drift, pnpm tries to self-switch versions at container start as the
// unprivileged `node` user, which cannot write to the global install.
describe("Dockerfile pnpm version", () => {
  it("matches the packageManager field in package.json", () => {
    const dockerfile = readFileSync(join(root, "Dockerfile"), "utf8");
    const pkg = JSON.parse(
      readFileSync(join(root, "package.json"), "utf8")
    ) as {
      packageManager?: string;
    };

    const arg = dockerfile.match(/^ARG PNPM_VERSION=(\S+)$/m)?.[1];
    // "pnpm@11.6.0" or "pnpm@11.6.0+sha512.<hash>"
    const declared = pkg.packageManager?.match(/^pnpm@([^+]+)/)?.[1];

    expect(arg).toBeDefined();
    expect(declared).toBeDefined();
    expect(arg).toBe(declared);
  });
});
