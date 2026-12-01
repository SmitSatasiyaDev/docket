import { beforeEach, describe, expect, it, vi } from "vitest";

// GET /api/files is public and serves attacker-influenced bytes from the app's
// own origin, so the response headers are the XSS defence: a fixed
// Content-Type, nosniff, forced download for anything that is not a plain
// image, and a locked-down CSP on SVG.

const download = vi.fn();

vi.mock("@/lib/storage", () => ({
  storage: { download: (key: string) => download(key) },
}));

async function get(...segments: string[]) {
  const { GET } = await import("@/app/api/files/[...key]/route");
  const request = new Request(
    `http://localhost/api/files/${segments.join("/")}`
  );
  return GET(request as never, {
    params: Promise.resolve({ key: segments }),
  });
}

beforeEach(() => {
  download.mockReset();
  download.mockResolvedValue(Buffer.from("bytes"));
});

describe("GET /api/files key handling", () => {
  it("returns 404 and never touches storage for a traversal key", async () => {
    const res = await get("..", "..", "proc", "self", "environ");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "File not found" });
    expect(download).not.toHaveBeenCalled();
  });

  it("returns 404 for a segment carrying a decoded %2F", async () => {
    const res = await get("../../proc/self/environ");
    expect(res.status).toBe(404);
    expect(download).not.toHaveBeenCalled();
  });

  it("returns 404 for a key outside the prefix allowlist", async () => {
    const res = await get("etc", "passwd");
    expect(res.status).toBe(404);
    expect(download).not.toHaveBeenCalled();
  });

  it("returns 404 with the same body when the file is missing", async () => {
    download.mockRejectedValue(new Error("ENOENT"));
    const res = await get("tickets", "t1", "gone.png");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "File not found" });
  });

  it("serves a valid key from storage", async () => {
    const res = await get("tickets", "t1", "a.png");
    expect(res.status).toBe(200);
    expect(download).toHaveBeenCalledWith("tickets/t1/a.png");
  });
});

describe("GET /api/files response headers", () => {
  it.each([
    ["a.png", "image/png"],
    ["a.jpg", "image/jpeg"],
    ["a.jpeg", "image/jpeg"],
    ["a.webp", "image/webp"],
    ["a.gif", "image/gif"],
    ["a.pdf", "application/pdf"],
    ["a.txt", "text/plain"],
  ])("serves tickets/%s inline as %s", async (file, type) => {
    const res = await get("tickets", "t1", file);
    expect(res.headers.get("Content-Type")).toBe(type);
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Content-Disposition")).toBeNull();
    expect(res.headers.get("Content-Security-Policy")).toBeNull();
  });

  it("serves a branding favicon .ico inline", async () => {
    const res = await get("branding", "favicon-x.ico");
    expect(res.headers.get("Content-Type")).toBe("image/x-icon");
    expect(res.headers.get("Content-Disposition")).toBeNull();
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });

  it.each([
    ["a.zip", "application/zip"],
    ["a.bin", "application/octet-stream"],
    ["a.html", "application/octet-stream"],
    ["a.unknown", "application/octet-stream"],
    ["noextension", "application/octet-stream"],
  ])("forces tickets/%s to download as %s", async (file, type) => {
    const res = await get("tickets", "t1", file);
    expect(res.headers.get("Content-Type")).toBe(type);
    expect(res.headers.get("Content-Disposition")).toBe("attachment");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });

  it("serves a legacy tickets/*.svg as a sandboxed download", async () => {
    const res = await get("tickets", "t1", "evil.svg");
    expect(res.headers.get("Content-Type")).toBe("image/svg+xml");
    expect(res.headers.get("Content-Disposition")).toBe("attachment");
    expect(res.headers.get("Content-Security-Policy")).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; sandbox"
    );
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });

  it("keeps branding SVG logos renderable in <img> but sandboxed", async () => {
    const res = await get("branding", "logo-x.svg");
    expect(res.headers.get("Content-Type")).toBe("image/svg+xml");
    expect(res.headers.get("Content-Disposition")).toBeNull();
    expect(res.headers.get("Content-Security-Policy")).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; sandbox"
    );
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });

  it("matches the extension case-insensitively", async () => {
    const res = await get("tickets", "t1", "EVIL.SVG");
    expect(res.headers.get("Content-Disposition")).toBe("attachment");
    expect(res.headers.get("Content-Security-Policy")).not.toBeNull();
  });

  it("keeps the existing Cache-Control", async () => {
    const res = await get("tickets", "t1", "a.png");
    expect(res.headers.get("Cache-Control")).toBe("private, max-age=3600");
  });
});
