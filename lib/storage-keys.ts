import path from "node:path";
import { createId } from "@paralleldrive/cuid2";

// Storage-key policy shared by the upload routes, the local-disk driver and the
// public GET /api/files route. Deliberately dependency-free (no env, no DB) so
// it can be unit-tested directly.

// First path segment of every key the app creates:
//   tickets/{ticketId}/{cuid}.{ext}  — ticket attachments (portal, agent, API, Zammad import)
//   branding/{logo|logo-dark|favicon}-{cuid}.{ext} — admin appearance uploads
// Add a prefix here when a new feature stores files, or /api/files will 404 it.
export const STORAGE_KEY_PREFIXES = ["tickets", "branding"] as const;

/** Structural validation of a storage key. Rejects empty segments, `.`/`..`,
 * backslashes, NUL and absolute paths — everything that could climb out of the
 * storage root or be read differently by the filesystem and the cloud SDK. */
export function isValidStorageKey(key: string): boolean {
  if (!key || key.includes("\\") || key.includes("\0")) {
    return false;
  }
  if (path.posix.isAbsolute(key) || path.win32.isAbsolute(key)) {
    return false;
  }
  return key
    .split("/")
    .every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

/** A valid key whose first segment is an allowed prefix and that names
 * something underneath it. */
export function isAllowedStorageKey(key: string): boolean {
  if (!isValidStorageKey(key)) {
    return false;
  }
  const [prefix, ...rest] = key.split("/");
  return (
    rest.length > 0 &&
    (STORAGE_KEY_PREFIXES as readonly string[]).includes(prefix)
  );
}

/** Builds a key from the (already URL-decoded) catch-all segments of
 * `/api/files/[...key]`. Next decodes `%2F` inside a segment, so a segment must
 * never itself contain `/`. Returns null for anything not servable. */
export function storageKeyFromSegments(segments: string[]): string | null {
  if (segments.some((segment) => segment.includes("/"))) {
    return null;
  }
  const key = segments.join("/");
  return isAllowedStorageKey(key) ? key : null;
}

/** Maps a key onto `baseDir` and refuses anything not strictly inside it. */
export function resolveUploadPath(baseDir: string, key: string): string {
  const root = path.resolve(baseDir);
  // Pass the key whole: an absolute key must resolve to itself (and be refused),
  // not be re-rooted under baseDir.
  const target = path.resolve(root, key);
  if (!target.startsWith(root + path.sep)) {
    throw new Error("Invalid storage key");
  }
  return target;
}

// Stored extension comes from the validated MIME type, never from the client's
// filename: the extension decides the Content-Type /api/files answers with, so a
// filename like `a.svg` declared as text/plain must not become an SVG on disk.
const MIME_EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/svg+xml": "svg",
  "image/x-icon": "ico",
  "image/vnd.microsoft.icon": "ico",
  "application/pdf": "pdf",
  "application/zip": "zip",
  "text/plain": "txt",
};

export function extensionForMimeType(mimeType: string): string {
  const base = mimeType.split(";")[0].trim().toLowerCase();
  return MIME_EXTENSIONS[base] ?? "bin";
}

/** Key for a ticket attachment: `tickets/{ticketId}/{cuid}.{ext}`, with the
 * extension taken from the validated MIME type. The original filename lives in
 * the DB only. */
export function ticketAttachmentKey(
  ticketId: string,
  mimeType: string
): string {
  return `tickets/${ticketId}/${createId()}.${extensionForMimeType(mimeType)}`;
}

// Fixed Content-Type allowlist for GET /api/files, keyed on the stored extension.
const CONTENT_TYPES: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  svg: "image/svg+xml",
  webp: "image/webp",
  ico: "image/x-icon",
  pdf: "application/pdf",
  zip: "application/zip",
  txt: "text/plain",
};

// Types the browser can render inline without executing anything: raster
// images, PDFs and plain text. Safe because the Content-Type is fixed (never
// guessed from the bytes) and every response carries nosniff. SVG is handled
// separately; everything else downloads.
const INLINE_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/x-icon",
  "application/pdf",
  "text/plain",
]);

const SVG_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

/** Response headers for serving `key` from /api/files. Applies to already-stored
 * keys too, so a legacy `tickets/.../x.svg` is neutralised without migration. */
export function getFileResponseHeaders(key: string): Record<string, string> {
  const name = key.split("/").pop() ?? "";
  const dot = name.lastIndexOf(".");
  const ext = dot === -1 ? "" : name.slice(dot + 1).toLowerCase();
  const contentType = CONTENT_TYPES[ext] ?? "application/octet-stream";

  const headers: Record<string, string> = {
    "Content-Type": contentType,
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "private, max-age=3600",
  };

  if (contentType === "image/svg+xml") {
    headers["Content-Security-Policy"] = SVG_CSP;
    // Branding logos are admin-uploaded and must render in <img>. Anything a
    // customer or agent could have uploaded under tickets/ is a download.
    if (!key.startsWith("branding/")) {
      headers["Content-Disposition"] = "attachment";
    }
  } else if (!INLINE_TYPES.has(contentType)) {
    headers["Content-Disposition"] = "attachment";
  }

  return headers;
}
