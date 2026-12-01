import { beforeEach, describe, expect, it, vi } from "vitest";

// The public-API upload path: the client-supplied filename must never decide
// the stored extension, because /api/files derives Content-Type from it.

const upload = vi.fn();

vi.mock("@/lib/storage", () => ({
  storage: {
    upload: (...args: unknown[]) => upload(...args),
    delete: vi.fn(),
  },
}));

beforeEach(() => {
  upload.mockReset();
  upload.mockResolvedValue(undefined);
});

describe("uploadDecodedAttachments", () => {
  it("stores a script-bearing evil.svg declared text/plain under a .txt key", async () => {
    const { uploadDecodedAttachments } = await import(
      "@/lib/tickets/api-attachments"
    );
    const [saved] = await uploadDecodedAttachments("t1", [
      {
        buffer: Buffer.from("<svg onload=alert(1)>"),
        filename: "evil.svg",
        fileSize: 21,
        mimeType: "text/plain",
      },
    ]);

    expect(saved.storageKey).toMatch(/^tickets\/t1\/[a-z0-9]+\.txt$/);
    expect(upload.mock.calls[0][0]).toBe(saved.storageKey);
    // The original filename is still what the DB and the UI show.
    expect(saved.filename).toBe("evil.svg");
  });

  it("uses .bin when the MIME type has no mapping", async () => {
    const { uploadDecodedAttachments } = await import(
      "@/lib/tickets/api-attachments"
    );
    const [saved] = await uploadDecodedAttachments("t1", [
      {
        buffer: Buffer.from("x"),
        filename: "page.html",
        fileSize: 1,
        mimeType: "text/html",
      },
    ]);
    expect(saved.storageKey).toMatch(/\.bin$/);
  });
});
