# File Uploads

## Overview

Customers and agents can attach files to tickets and comments. Files are stored via the driver-switched adapter in `lib/storage.ts` — local disk by default, or S3/Cloudflare R2 via [files-sdk](https://files-sdk.dev) when configured. See `STORAGE_DRIVER` below.

---

## Rules

| Rule | Value |
|------|-------|
| Allowed types | JPG, JPEG, PNG, PDF, ZIP, TXT |
| Max file size | 10 MB per file (default) |
| Max attachments per message | 5 (default; a submission or a single reply) |
| Max attachment count per ticket | **No limit** |
| Max combined attachment size per ticket | 250 MB (default; all messages and replies together) |

The file size, per-message count and per-ticket storage are admin-configurable (Admin → Ticket Config → Attachment Limits); the values above are the defaults.

Docket limits files **per message**, size **per file** and the **combined size per ticket**; it does not cap how many attachments a ticket holds, so long conversations keep receiving files until the ticket's storage allowance is used.

**How the storage limit works:** `existing attachment bytes + new attachment bytes ≤ limit`. Existing usage is the sum of `ticket_attachments.file_size` for the ticket (every message and reply, including attachments moved in by a merge). A message that would exceed the allowance is rejected whole — files are never silently dropped; exactly reaching the limit is allowed. For a new ticket only the submission's own total counts. The check runs on every upload path (portal create, API create, customer/agent/API replies) and, for replies, again inside the reply transaction under a ticket row lock so concurrent uploads can't exceed it. A ticket already at or above the limit (for example after a merge) keeps all its files and they stay downloadable, but takes no new attachments until usage is back under the limit (text-only replies still work). Lowering the setting never deletes anything. Effective values come from `getAttachmentLimits()` (`lib/settings.ts`); defaults and validation live in `lib/tickets/attachment-limits.ts`.

---

## Validation

Validation is enforced **both client-side and server-side**. Client-side validation gives immediate feedback; server-side validation is the authoritative check.

### Allowed MIME Types

```
image/jpeg
image/png
application/pdf
application/zip
text/plain
```

### Checks (server-side)

1. File size ≤ the configured max (default 10 MB).
2. MIME type is in the allowed list (checked from `Content-Type` — not just file extension).
3. Files in this message ≤ the configured per-message cap (existing attachments are not counted toward the count).
3a. The ticket's existing attachment bytes plus this message's bytes ≤ the per-ticket storage limit.
4. The customer token (or agent session) is valid for the ticket.

If any check fails, return `400` with a descriptive `{ error: string }`.

---

## Storage

Files are stored via the driver-switched adapter in `lib/storage.ts`. All
three drivers implement the same interface (`upload`, `download`, `delete`,
`url`) so nothing else in the app changes when you switch drivers.

### Storage Key Format

```
tickets/{ticketId}/{cuid}.{ext}        ticket attachments
branding/{logo|logo-dark|favicon}-{cuid}.{ext}   Admin → Appearance uploads
```

Example: `tickets/cm3abc123/cm9xyz456.png`

The `cuid` ensures no filename collisions if the same filename is uploaded multiple times.

**The extension comes from the validated MIME type, never from the client's filename.** `extensionForMimeType()` in `lib/storage-keys.ts` maps the allowed MIME types to an extension (`image/jpeg` → `jpg`, `text/plain` → `txt`, …) and falls back to `bin`; `ticketAttachmentKey()` builds ticket keys with it. This matters because `/api/files` picks the response `Content-Type` from the stored extension. The original filename is kept in the `ticket_attachments` row and shown in the UI, but never appears in the key.

### `STORAGE_DRIVER` — choosing a driver

Set from **Admin → Integrations** (or the setup wizard's Integrations step)
— takes effect on the next upload/download/delete, no restart needed. Env
vars (see `.env.example`) remain a fallback for any field the DB doesn't
have a value for; a driver/credential missing from both throws when storage
is actually used (`getStorageSettings()` in `lib/integration-settings.ts`),
not eagerly at boot like before — the driver can now come from the DB, which
an eager boot-time env parse can't see.

| `STORAGE_DRIVER` | Backend | Required config |
|---|---|---|
| `local` (default) | Local disk | none |
| `s3` | AWS S3, or any S3-compatible provider | `S3_BUCKET`, `S3_REGION` (+ credentials — see below) |
| `r2` | Cloudflare R2 | `R2_BUCKET`, `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` |

Optional for either cloud driver: `STORAGE_PUBLIC_BASE_URL` (a CDN/custom
domain bound to the bucket). Docket never needs it — see "Serving
files" below — it only matters if you also point other tooling at the
bucket directly.

#### `local` (local disk, default)

- Files stored in `./uploads/` at the project root — `/app/uploads` inside
  the Docker image (`Dockerfile` sets `WORKDIR /app`).
- **In Docker, this directory MUST be a persistent volume, or every
  redeploy wipes all uploaded files** (the container filesystem resets
  from the image each time). All three compose files already mount one, pinned to the
  literal name `docket_uploads` (not left to Compose's default
  `<project>_<volume>` auto-naming), because some deploy tools don't keep
  the compose project name stable across redeploys, which silently
  creates a fresh, empty volume each time and orphans the old one.
- If you deploy via a platform that generates its own Compose invocation
  (Dokploy, Coolify, etc.) rather than running `docker compose up -d`
  against these files directly, verify on the host that the SAME volume
  name is reused across deploys: `docker volume ls`, then
  `docker volume inspect docket_uploads` should show the same
  volume before and after a redeploy, with `Mountpoint` contents that
  persist.

#### `s3` / `r2` (cloud object storage)

- Implemented via [files-sdk](https://files-sdk.dev) (`files-sdk/s3` /
  `files-sdk/r2`), dynamically imported only when selected — the default
  `local` path never loads it, so there's no added cold-start cost for
  deployments that don't use it.
- S3 credentials: enter an access key/secret from Admin → Integrations, or
  fall back to the standard AWS credential chain (`AWS_ACCESS_KEY_ID` /
  `AWS_SECRET_ACCESS_KEY` env vars, an IAM role, or a shared profile) — not
  a Docket-specific variable, so it's only used when Integrations has
  nothing saved.
- R2 credentials: same idea — Integrations, or `R2_ACCESS_KEY_ID` /
  `R2_SECRET_ACCESS_KEY` env vars as a fallback (the adapter reads those
  exact names itself when neither is passed explicitly).
- Survives host loss and works across multiple app replicas — no volume
  to manage, unlike `local`.
- Any other S3-compatible provider (MinIO, DigitalOcean Spaces, Backblaze
  B2, Wasabi, …) also works through the `s3` driver by pointing it at a
  custom endpoint — see [files-sdk's S3 adapter docs](https://files-sdk.dev/adapters/s3)
  if you need that; `lib/storage.ts` would need one extra option passed
  through (`endpoint`) to expose it — not wired up today since no request
  for it yet.

### Serving files

Regardless of driver, `storage.url(key)` always returns
`/api/files/{key}` — never a direct or signed cloud URL. `GET
/api/files/[...key]` calls `storage.download()` under the hood (works
identically for every driver) and streams the bytes back. This is
deliberate, not a limitation:

- Keeps `storage.url()` **synchronous** — callers build it inline in
  `.map()` (e.g. `items.map(a => ({ url: storage.url(a.storageKey) }))`)
  without awaiting per attachment.
- Keeps file serving in Docket's own route rather than handing out cloud
  URLs (signed or public) directly.

`/api/files` does **not** check who is asking: it is public, and a file
is protected only by its unguessable key (a `cuid` inside the ticket's
folder). What the route does enforce, for every driver:

- **Key validation** (`storageKeyFromSegments()` in `lib/storage-keys.ts`).
  The key must have no empty segments, no `.` or `..`, no backslash or NUL,
  must not be absolute, and no URL segment may itself contain `/` (Next decodes
  `%2F`). Its first segment must be one of the allowed prefixes, `tickets` or
  `branding`, with something beneath it. Anything else returns `404
  { "error": "File not found" }`, the same as a missing file. When a feature
  starts storing files under a new prefix, add it to `STORAGE_KEY_PREFIXES`.
- **Containment on the local driver.** Every `upload`, `download` and `delete`
  resolves the path and refuses anything not strictly inside `./uploads`.
- **Fixed `Content-Type`**, from the stored extension: `jpg`/`jpeg`, `png`,
  `gif`, `webp`, `ico`, `svg`, `pdf`, `zip`, `txt`. Any other extension is
  `application/octet-stream`.
- **`X-Content-Type-Options: nosniff`** on every response.
- **`Content-Disposition: attachment`** for everything except raster images
  (JPEG, PNG, WebP, GIF, ICO), PDFs and plain text, which still open inline.
  That is safe because the `Content-Type` is fixed and `nosniff` stops the
  browser from guessing a different one. ZIPs and unknown types download
  instead of rendering on the app's origin.
- **SVG** is sent with `Content-Security-Policy: default-src 'none';
  style-src 'unsafe-inline'; sandbox`, so scripts cannot run even if the file
  is opened directly. Under `tickets/` an SVG is also an attachment download.
  Under `branding/` it has no `Content-Disposition`, so SVG logos still render
  in `<img>`.
- `Cache-Control: private, max-age=3600` as before.

These rules apply to files stored before this change too, because they are
decided at read time from the key. SVG is not in the ticket-attachment MIME
allowlist (it is only accepted for branding uploads), but an older `.svg` key
may exist from before the extension was derived from the MIME type.

### DB Storage

- The `ticket_attachments` table stores the **storage key**, never a full URL.
- Serving URLs are generated on demand via `storage.url(key)` — see above.
- Never persist URLs in the database.

---

## Upload Flow

### Customer Upload (during ticket creation)

1. Customer selects files in the create ticket form.
2. Files are uploaded via `POST /api/tickets/{id}/attachments` immediately on form submit (multipart/form-data).
3. Server validates and stores each file, returns `storageKey`.
4. `ticket_attachments` records are created.

### Agent/Customer Upload (on comment)

1. Files are selected in the reply form.
2. Submitted as multipart/form-data alongside the comment content.
3. Server creates the comment first, then creates attachment records linked to `commentId`.

---

## Deletion

When an attachment is deleted (admin action):

1. `storage.delete(storageKey)` is called first.
2. If storage delete fails: log the error but proceed (orphaned storage files are acceptable — unrecoverable attachments are worse).
3. `ticket_attachments` record is deleted from DB.

When a ticket is deleted (admin spam deletion):

1. Fetch all `ticket_attachments.storageKey` for the ticket.
2. Delete each file from storage.
3. Then delete all DB records (cascade handles tickets → comments → attachments).

---

## API Endpoints

| Method | Route | Auth | Description |
|--------|-------|------|-------------|
| POST | `/api/tickets/{id}/attachments` | Customer (token) or Agent | Upload attachment(s) |
| GET | `/api/files/[...key]` | Public | Serve file from storage |
| DELETE | `/api/tickets/{id}/attachments/{attachmentId}` | Agent/Admin | Delete attachment |

---

## UI Notes

- The file input uses `Button` from `components/ui/button.tsx` styled as a file picker — not a native `<input type="file">` left unstyled.
- Show a file list below the picker with: filename, file size (human-readable), a remove button.
- Show a progress indicator during upload.
- Show clear error messages for each failure type:
  - "File too large. Maximum size is N MB." (N = configured limit)
  - "File type not allowed. Accepted types: JPG, PNG, PDF, ZIP, TXT."
  - "You can attach up to N file(s) per message." (N = configured limit)
  - "This ticket has reached its attachment storage limit. Remove existing attachments if permitted, or contact an administrator."
  - "The combined size of these attachments (X MB) exceeds this ticket's remaining attachment storage (Y MB of Z MB)."
- Allowed types and size limit are shown as helper text below the file picker (always visible, not only on error).
