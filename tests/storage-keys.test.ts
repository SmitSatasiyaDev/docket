import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  extensionForMimeType,
  isAllowedStorageKey,
  isValidStorageKey,
  resolveUploadPath,
  STORAGE_KEY_PREFIXES,
  storageKeyFromSegments,
  ticketAttachmentKey,
} from "@/lib/storage-keys";

// /api/files is public and the local driver maps keys onto the filesystem, so
// the key is attacker-controlled input. These tests pin the shapes that must
// never reach the disk (or a cloud bucket).

describe("isValidStorageKey", () => {
  it("accepts keys the app actually creates", () => {
    expect(isValidStorageKey("tickets/cm3abc/cm9xyz.png")).toBe(true);
    expect(isValidStorageKey("branding/logo-cm9xyz.svg")).toBe(true);
  });

  it("accepts legacy filename-derived extensions", () => {
    expect(isValidStorageKey("tickets/cm3abc/cm9xyz.JPEG")).toBe(true);
  });

  it.each([
    ["empty key", ""],
    ["parent traversal", "../etc/passwd"],
    ["nested parent traversal", "tickets/../../etc/passwd"],
    ["trailing parent segment", "tickets/abc/.."],
    ["current-dir segment", "tickets/./abc.png"],
    ["decoded %2F traversal", "../../proc/self/environ"],
    ["empty segment (double slash)", "tickets//abc.png"],
    ["leading slash (absolute path)", "/etc/passwd"],
    ["trailing slash", "tickets/abc/"],
    ["backslash separator", "tickets\\abc.png"],
    ["backslash traversal", "..\\..\\windows\\win.ini"],
    ["NUL byte", "tickets/abc.png\0.txt"],
    ["Windows drive path", "C:/windows/win.ini"],
  ])("rejects %s", (_name, key) => {
    expect(isValidStorageKey(key)).toBe(false);
  });
});

describe("isAllowedStorageKey", () => {
  it("allows every prefix the app creates", () => {
    expect(STORAGE_KEY_PREFIXES).toEqual(["tickets", "branding"]);
    expect(isAllowedStorageKey("tickets/t1/a.png")).toBe(true);
    expect(isAllowedStorageKey("branding/logo-a.png")).toBe(true);
  });

  it("rejects keys outside the allowlist", () => {
    expect(isAllowedStorageKey("etc/passwd")).toBe(false);
    expect(isAllowedStorageKey("uploads/a.png")).toBe(false);
    expect(isAllowedStorageKey("ticketsx/a.png")).toBe(false);
    expect(isAllowedStorageKey("Tickets/a.png")).toBe(false);
  });

  it("rejects a bare prefix with nothing under it", () => {
    expect(isAllowedStorageKey("tickets")).toBe(false);
    expect(isAllowedStorageKey("branding")).toBe(false);
  });

  it("rejects an allowed prefix followed by traversal", () => {
    expect(isAllowedStorageKey("tickets/../../etc/passwd")).toBe(false);
  });
});

describe("storageKeyFromSegments", () => {
  it("joins plain catch-all segments", () => {
    expect(storageKeyFromSegments(["tickets", "t1", "a.png"])).toBe(
      "tickets/t1/a.png"
    );
  });

  it("rejects a segment that carries an encoded slash (..%2F decoded)", () => {
    expect(storageKeyFromSegments(["..", "..", "proc"])).toBeNull();
    expect(storageKeyFromSegments(["../../proc/self/environ"])).toBeNull();
    expect(storageKeyFromSegments(["tickets", "a/b.png"])).toBeNull();
  });

  it("rejects empty segments, backslashes and unknown prefixes", () => {
    expect(storageKeyFromSegments([])).toBeNull();
    expect(storageKeyFromSegments(["tickets", "", "a.png"])).toBeNull();
    expect(storageKeyFromSegments(["tickets", "..\\a.png"])).toBeNull();
    expect(storageKeyFromSegments(["secrets", "a.png"])).toBeNull();
  });
});

describe("resolveUploadPath", () => {
  let base: string;

  beforeAll(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), "docket-uploads-"));
  });

  afterAll(() => {
    fs.rmSync(base, { recursive: true });
  });

  it("resolves a normal key inside the base directory", () => {
    expect(resolveUploadPath(base, "tickets/t1/a.png")).toBe(
      path.join(base, "tickets", "t1", "a.png")
    );
  });

  it.each([
    "../outside.txt",
    "tickets/../../outside.txt",
    "tickets/../../../etc/passwd",
    "/etc/passwd",
  ])("refuses %s", (key) => {
    expect(() => resolveUploadPath(base, key)).toThrow("Invalid storage key");
  });

  it("refuses the base directory itself", () => {
    expect(() => resolveUploadPath(base, "")).toThrow("Invalid storage key");
    expect(() => resolveUploadPath(base, ".")).toThrow("Invalid storage key");
  });

  it("refuses a sibling directory that shares the base name as a prefix", () => {
    const sibling = `${path.basename(base)}-evil`;
    expect(() => resolveUploadPath(base, `../${sibling}/a.txt`)).toThrow(
      "Invalid storage key"
    );
  });
});

describe("extensionForMimeType", () => {
  it.each([
    ["image/jpeg", "jpg"],
    ["image/png", "png"],
    ["image/webp", "webp"],
    ["image/gif", "gif"],
    ["image/svg+xml", "svg"],
    ["image/x-icon", "ico"],
    ["image/vnd.microsoft.icon", "ico"],
    ["application/pdf", "pdf"],
    ["application/zip", "zip"],
    ["text/plain", "txt"],
  ])("maps %s to %s", (mime, ext) => {
    expect(extensionForMimeType(mime)).toBe(ext);
  });

  it("falls back to bin for anything unmapped", () => {
    expect(extensionForMimeType("text/html")).toBe("bin");
    expect(extensionForMimeType("application/octet-stream")).toBe("bin");
    expect(extensionForMimeType("")).toBe("bin");
  });

  it("ignores case and media-type parameters", () => {
    expect(extensionForMimeType("Text/Plain; charset=utf-8")).toBe("txt");
  });

  it("never lets a client filename pick the extension", () => {
    // A script-bearing "a.svg" declared as text/plain is stored as .txt.
    expect(extensionForMimeType("text/plain")).not.toBe("svg");
  });
});

describe("ticketAttachmentKey", () => {
  it("builds tickets/{ticketId}/{cuid}.{ext} from the MIME type", () => {
    const key = ticketAttachmentKey("t1", "image/png");
    expect(key).toMatch(/^tickets\/t1\/[a-z0-9]+\.png$/);
    expect(isAllowedStorageKey(key)).toBe(true);
  });

  it("stores a script-bearing a.svg declared text/plain as .txt", () => {
    // The caller keeps "a.svg" as the DB filename; only the key is derived here.
    expect(ticketAttachmentKey("t1", "text/plain")).toMatch(/\.txt$/);
  });

  it("falls back to .bin for an unmapped MIME type", () => {
    expect(ticketAttachmentKey("t1", "text/html")).toMatch(/\.bin$/);
  });

  it("makes a new key every call", () => {
    expect(ticketAttachmentKey("t1", "image/png")).not.toBe(
      ticketAttachmentKey("t1", "image/png")
    );
  });
});
