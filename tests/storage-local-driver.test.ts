import fs from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

// The local driver must refuse keys that resolve outside ./uploads on every
// operation, even if a caller skipped route-level validation.

vi.mock("@/lib/integration-settings", () => ({
  getStorageSettings: async () => ({ driver: "local" }),
}));

const escapeTarget = path.join(process.cwd(), "docket-traversal-probe.txt");

afterAll(() => {
  // Only reached with something to remove if the guard failed.
  fs.rmSync(escapeTarget, { force: true });
});

describe("storage (local driver) containment", () => {
  it("refuses to download outside the uploads directory", async () => {
    const { storage } = await import("@/lib/storage");
    await expect(storage.download("../package.json")).rejects.toThrow(
      "Invalid storage key"
    );
    await expect(storage.download("/etc/hostname")).rejects.toThrow(
      "Invalid storage key"
    );
  });

  it("refuses to upload outside the uploads directory", async () => {
    const { storage } = await import("@/lib/storage");
    await expect(
      storage.upload(
        "../docket-traversal-probe.txt",
        Buffer.from("x"),
        "text/plain"
      )
    ).rejects.toThrow("Invalid storage key");
    expect(fs.existsSync(escapeTarget)).toBe(false);
  });

  it("refuses to delete outside the uploads directory", async () => {
    fs.writeFileSync(escapeTarget, "keep me");
    const { storage } = await import("@/lib/storage");
    await expect(
      storage.delete("../docket-traversal-probe.txt")
    ).rejects.toThrow("Invalid storage key");
    expect(fs.existsSync(escapeTarget)).toBe(true);
  });
});
