# Authentication

## Overview

Docket has two completely separate authentication flows:

| Actor | Flow | Login Required |
|-------|------|----------------|
| Customer | No account. Name + email on ticket form. Access tickets via secure email link. | No |
| Agent | Full Better Auth session via magic link or Google OAuth | Yes |
| Admin | Full Better Auth session via magic link or Google OAuth | Yes |

Customers are never redirected to the agent login page. Agents and admins are never shown the customer portal without a valid session.

---

## 1. Customer Access (No Login)

Customers do not create an account or set a password. They identify themselves by providing their **name and email** when submitting a ticket.

### Creating a Ticket

1. Customer visits `/` (public — no auth required).
2. Fills in: Full Name, Email Address, Subject, Description, Category, optional file attachments.
3. Submits the form.
4. System creates the ticket and sends a **confirmation email** to the provided address containing:
   - Ticket number and subject
   - A **secure ticket link** valid indefinitely: `/ticket/{ticketId}?token={ticketToken}`
   - A link to view all their tickets: `/my-tickets` (prompts for email, sends an access link)

### Accessing a Ticket

- Customer clicks the link in their email.
- The `ticketToken` is validated against the DB (`ticket.customer_token`).
- If valid: the ticket detail page is shown — no session created.
- If invalid/missing: show an error page with a link to request a new access email.

The `ticketToken` is a cuid2 generated at ticket creation time and stored in the `ticket` row. It never expires. Customers can bookmark the link.

### Viewing All Tickets

If a customer wants to see all tickets they have submitted:

1. They go to `/my-tickets`.
2. They enter their email address.
3. The system sends an email with links to all open tickets for that email (the individual per-ticket secure links, not a session).
4. No session is created — each link navigates to the individual ticket detail.

This is not a traditional "login" — it is simply a convenience email listing their tickets.

### Security for Customer Access

- `ticket.customer_token` is never exposed in any agent/admin API response.
- A customer can only access a ticket via its token — they cannot guess or enumerate other ticket IDs.
- Internal notes (`is_internal = true`) are always stripped from customer-facing API responses server-side.
- The "view all tickets" email only sends ticket links for the requesting email address — never for other customers.

---

## 2. Agent & Admin Login (Better Auth)

Agents and admins authenticate via Better Auth with three supported methods:

| Method | Description |
|--------|-------------|
| Email & Password | Agent enters email + password → session created immediately. Works with **zero external dependencies** — no SMTP, no OAuth provider — which is why it's the recommended bootstrap path for a fresh self-hosted install. |
| Magic Link | Agent enters email → receives a one-time sign-in link → clicks it → session created. Requires SMTP to be configured (`lib/email`). |
| Google OAuth | Agent clicks "Sign in with Google" → OAuth flow → session created. Requires a Client ID / Secret, set from **Admin → Integrations** or `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` (see `lib/integration-settings.ts`). |

There is **no public self-registration** for any method — a user account only ever comes into existence via the first-run setup wizard (`/setup`, see below), `pnpm create:admin` (script), an admin promoting an existing magic-link/Google sign-up (`pnpm make:admin` or the admin panel), or an admin adding them from `/admin/users` (see "Adding a New Agent/Admin" below). Password accounts are never created by an open sign-up form.

**Password sign-up over HTTP is refused.** Better Auth exposes `POST /api/auth/sign-up/email`, so `lib/auth-policy.ts` (wired into `hooks.before` in `lib/auth.ts`) rejects it with `403` whenever the call arrives over HTTP, whether or not password sign-in is enabled. Because the hook runs before the endpoint, a refused call also never reaches the "user already exists" check, so it cannot be used to find out which emails belong to staff. Password accounts are created only by in-process calls to `auth.api.signUpEmail` (the setup wizard and `pnpm create:admin` through `lib/bootstrap-admin.ts`, and `scripts/migrate-zammad-users.ts`) or by an admin through "Add User" (`POST /api/users`). In-process calls carry no `ctx.request`, which is how the hook tells them apart; it is deliberate that `emailAndPassword.disableSignUp` is **not** used, since that would also block these server-side calls. Magic link and Google sign-in do not go through the sign-up endpoint: a first-time sign-in with either creates a `user` with no portal access until an admin assigns a role (see "Roles").

### First-Run Setup (`/setup`)

On a brand-new install (no admin user exists yet), the operator does **not** need to run a CLI command — the app serves a guided setup wizard so the first admin can be created from the browser:

1. Any visit to `/` or `/login` redirects to `/setup` while no admin exists (see the `isSetupComplete()` guard in `lib/setup.ts` — "setup is complete" ≡ "at least one `admin` user exists").
2. The wizard (`app/(setup)/setup`) collects a color theme + appearance in step 1 (live preview via `ThemeProvider`) and the admin's name / email / password in step 2.
3. `POST /api/setup` creates the admin (via `createAdminUser` in `lib/bootstrap-admin.ts`, the same path as `pnpm create:admin`), seeds default statuses/categories/priorities (`lib/seed-defaults.ts`), and persists the chosen theme to `platform_settings`.
4. The wizard auto-signs-in with the just-created credentials, then step 3 offers optional SMTP / Google OAuth / Pusher Channels / push notifications (Pusher Beams or Web Push) / storage setup (same forms as **Admin → Integrations**, skippable and revisitable any time — see `lib/integration-settings.ts`) before landing on `/dashboard`.

**Security:** `POST /api/setup` and the `/setup` page are intentionally unauthenticated (there's no admin to authenticate as yet) but **self-disabling** — both check for an existing admin (`hasAdminUser()` in `lib/setup.ts`) and return `403` / redirect to `/login` the moment one exists, so the bootstrap path can never be replayed to mint a second admin on a live install. `pnpm create:admin` remains available as a CLI alternative.

**Concurrent first requests.** "No admin yet" and "create the admin" are two steps, so on its own the check would let several requests that arrive together each create an admin. `POST /api/setup` therefore takes a Postgres advisory lock (`withSetupLock` in `lib/setup.ts`, `pg_try_advisory_xact_lock`) and checks again for an admin inside it. The lock is transaction-scoped, so Postgres releases it however the request ends, and it does not wait: a request that finds it held answers `409` ("Setup is already being completed. Try again in a moment.") and one that finds an admin answers `403`. The lock holds no rows, so Better Auth's own writes inside `auth.api.signUpEmail` (made on other pool connections) never wait on it. `pnpm create:admin` is not locked: it may legitimately add several admins, and the `user.email` unique constraint already stops a duplicate address.

### Sign-In Method Toggles

An admin can enable/disable each method at runtime from **`/admin/appearance`** (stored in `platform_settings`: `passwordLoginEnabled`, `magicLinkEnabled`, `googleLoginEnabled`). Fresh install default: only `passwordLoginEnabled` is `true` — matches `pnpm create:admin` being the zero-dependency bootstrap path (no SMTP/OAuth required to get in the door). An admin opts into magic link and/or Google afterward once SMTP/OAuth credentials are actually configured. This is enforced **server-side**, not just hidden in the UI: `lib/auth.ts` registers a `hooks.before` hook (the rules live in `lib/auth-policy.ts`) that rejects `/sign-in/email`, `/sign-in/magic-link`, and `/sign-in/social` requests when the corresponding toggle is off, so a disabled method can't be used by calling the API directly. The **completion steps** follow the same toggle, so turning a method off also stops links already in flight: `GET /magic-link/verify` (the emailed link) is refused when `magicLinkEnabled` is off, and the Google OAuth callback (`/callback/:id` with `id = google`, GET or POST) is refused when `googleLoginEnabled` is off. Both are followed by a browser, so instead of JSON they answer a `302` to `/login?error=magic_link_disabled` or `/login?error=google_disabled`, and the login form shows a message ("Magic link sign-in is turned off…" / "Google sign-in is turned off…"). A refused magic link is not consumed: switching the method back on makes it work again until its 5 minutes are up. The password-reset endpoints (`/request-password-reset`, `/reset-password`) answer `403` when `passwordLoginEnabled` is off. The settings UI (and the API route backing it) refuses to let all three be disabled at once — at least one method must always remain reachable.

Google's toggle only controls whether the *configured* provider is offered — turning it on without a Client ID/Secret set (via Integrations or env) does nothing (the switch is disabled in the UI in that case). Google credentials are resolved once, at process startup (`lib/auth.ts` reads `getGoogleOAuthSettings()` via a top-level `await`, since Better Auth builds `socialProviders` synchronously) — unlike every other integration, saving new Google credentials from Admin → Integrations needs an app restart (`docker compose restart app`) before sign-in picks them up, even though the UI reflects the saved value immediately.

**Credential verification:** the SMTP and Google Sign-in cards on Admin → Integrations don't just check that the fields are non-empty. A "Test connection" button runs a real check on demand (SMTP: `nodemailer`'s `transporter.verify()` — a full connect + auth handshake with no mail sent; Google: an OAuth token exchange with a deliberately invalid code, whose error tells apart a bad client ID/secret pair from a bad code — see `lib/integration-test.ts`), and the same check runs automatically on every Save. The result (`{host,google}LastTestedAt/Ok/Error` on `integration_settings`) drives the badge: "Not configured" → "Configured" (saved, never tested) → "Verified `<relative time>`" or "Needs attention" (saved but the last check failed, with the server's error shown inline). For Google, "Verified" only means the credentials themselves are valid — the running server still needs a restart to pick them up, per the note above.

### Sign-In Flow

1. Agent/admin visits `/login`.
2. Chooses a method from whichever are currently enabled: password, magic link, or Google OAuth. When both password and magic link are enabled, a small link lets them switch between the two.
3. **Password:** Submits email + password → session created immediately, redirected to `/post-auth`.
4. **Magic link:** Always shows: `"If this email is valid, a sign-in link has been sent."` regardless of whether the email exists (prevents account enumeration).
5. **Google OAuth:** Redirects to Google → returns to the app → session created.
6. On success: redirected to `/dashboard` (via `/post-auth`).
7. On failure: password shows `"Invalid email or password."`. An expired or already-used magic link has no session to land on, so Better Auth's redirect (`/post-auth?error=INVALID_TOKEN`) ends back at `/login` without a message; request a new link there. A link or Google round trip for a method an admin has since turned off lands on `/login` with an explanatory message (see [Sign-In Method Toggles](#sign-in-method-toggles)).

### Password Rules

- Minimum **8 characters** (`emailAndPassword.minPasswordLength` in `lib/auth.ts`).
- Hashed and stored by Better Auth in the `account` table (`provider_id = 'credential'`) — the app never handles raw password hashing itself.
- `requireEmailVerification` is off — self-hosted installs may not have SMTP configured, so password sign-in must not depend on receiving an email.
- **Self-service reset:** `/forgot-password` → email + Better Auth's `sendResetPassword` (`lib/auth.ts`) sends a link via `resetPasswordTemplate` → `/reset-password?token=...` sets a new password. Same generic-success-message anti-enumeration pattern as magic link, and the response time doesn't reveal an account either: Better Auth does the render, queue and audit work only for an existing account, so `lib/auth.ts` sets `advanced.backgroundTasks` (`lib/auth-background.ts`) to run `sendResetPassword` after the response (a failure is logged, never raised). That assumes a long-running Node process, which is how Docket deploys; on a serverless host the task could be cut short. Magic-link requests need no such step: the plugin calls `sendMagicLink` for every address without looking the user up. Reset link expires in **1 hour**, single-use (Better Auth's `verification` table). Blocked entirely (`403`) if `passwordLoginEnabled` is off — there's nothing to reset into.
- **Admin-initiated reset:** an admin can directly set a new password for any user from **`/admin/users`** ("Reset Password") — no old password required, no email sent. Backed by Better Auth's admin plugin (`auth.api.setUserPassword`, `PATCH /api/users/[id]` with `{ password }`). Hidden when `passwordLoginEnabled` is off (nothing to reset into). Logged via `user.password_set_by_admin` in the audit log.
- **Sessions end on reset.** `emailAndPassword.revokeSessionsOnPasswordReset` is on in `lib/auth.ts`, so a completed reset (emailed link, or the profile "Set a password" flow below) deletes **every** session of that user. The reset page (`app/(auth)/_components/reset-password-form.tsx`) then signs the user straight back in with the password they just chose, so on the device where they did it they land on `/post-auth` signed in with a brand-new session; every other device is signed out. If that automatic sign-in fails (for example the token had already been consumed), they are sent to `/login?passwordReset=1`, which shows a "password updated, sign in" notice.
- **Admin-set passwords end sessions too.** `PATCH /api/users/[id]` with `{ password }` deletes the target user's sessions after Better Auth's `setUserPassword` succeeds (that call rewrites the hash but leaves sessions alive). If the admin sets their **own** password, the session they are using is kept and their others are deleted.

### Changing Your Email (Profile)

`/dashboard/profile` → **Email Address** (`changeEmailAction` in `app/actions/profile.ts`). The address is never changed on the strength of the session alone, and the change never leaves `email_verified = false`. Which proof is used depends on whether SMTP can send mail (`isSmtpConfigured()` in `lib/integration-settings.ts`, the same check the rest of the app uses):

**SMTP configured — confirm from the new inbox.**

1. The action validates the address, checks no other user has it, then creates a single-use token (`lib/email-change.ts`). The email does **not** change yet and the user is told to check the new inbox.
2. The token is 32 random bytes (base64url). It is stored in Better Auth's `verification` table as `identifier = change-email:<sha256(token)>`, `value = {"userId","newEmail"}`, expiring in **24 hours**. Only the SHA-256 is stored, so the raw token exists only in the emailed link. A new request deletes the user's earlier pending request.
3. Two emails are queued through `enqueueEmail`: a confirmation link `/confirm-email?token=…` to the **new** address (`lib/email/templates/email-change-confirm.ts`), and a short "an email change to X was requested" notice, with no link, to the **old** address (`email-change-notice.ts`). Both are fixed designs, not admin-editable templates, like the magic-link and reset emails. Audit: `profile.email_change_requested`.
4. `/confirm-email` (`app/(auth)/confirm-email/page.tsx`, in the unauthenticated `(auth)` group because the link may be opened where nobody is signed in) shows the new address and a **Confirm email change** button. Opening the page only *reads* the token — mail scanners prefetch links — and the button submits a POST server action (`confirmEmailChangeAction`).
5. The action claims the token by deleting it (so two clicks cannot both win), checks the expiry, re-checks that no other account now uses the address, and sets `user.email` with `email_verified = true`, in one transaction. It audits `profile.email_changed` and queues a "your email was changed" notice to the old address. An unknown, used or expired token shows "This link has expired or has already been used."
6. **Sessions are left alone.** The person did not change, only the address; the confirm step has no session to compare against anyway.

**SMTP not configured — current password.** There is no inbox to prove, so the form shows a **Current password** field and the action verifies it with Better Auth's server-only `auth.api.verifyPassword` (reads the session from the request headers, checks the user's `credential` account). A wrong password is rejected. On success the email changes immediately with `email_verified = true` and `profile.email_changed` is audited. A user with no `credential` account (magic link / Google only) is told to set a password first or ask an admin to change the address.

### Setting a First Password (Profile)

A user with no `credential` account (magic link or Google only) can press **Set a password** on the profile page. `requestPasswordSetupAction` mints a token in Better Auth's reset-password format (`lib/password-setup-token.ts`) and redirects to `/reset-password?token=…`. Because that makes the session the only proof of identity, the server refuses unless:

- the account has **no** `credential` account yet (otherwise it is not a way to replace a password — use **Change password**), and
- the session is **fresh**: created within Better Auth's `session.freshAge` (not set in `lib/auth.ts`, so its default of **24 hours**; read from `auth.$context` by `lib/session-freshness.ts`). A stale session gets no token. The card says to sign in again and offers a **Sign out and sign in again** button.

### Adding a New Agent/Admin

An admin can add a new agent/admin from **`/admin/users`** ("Add User") instead of requiring `pnpm create:admin` for every account — `POST /api/users` (admin only). This is the **only** way to create an agent/admin account from the app; there is no email-invite flow.

1. Admin enters name, email, role (agent/admin), and the new user's password, then submits.
2. A `user` row is created (`emailVerified: true`), then the password is set via Better Auth's admin plugin (`auth.api.setUserPassword`). If setting the password fails, the `user` row is rolled back so no password-less account is left behind.
3. **No email is sent.** The admin passes the password to the new user out of band; the user signs in at `/login` like anyone else, and can change it from their profile afterwards.
4. Password sign-in must be enabled — the route returns `403` when `passwordLoginEnabled` is off, and the dialog shows a pointer to `/admin/appearance` instead of the form.

### Magic Link Rules

- Valid for **5 minutes** (300 seconds, Better Auth's default; `lib/auth.ts` does not override `expiresIn`).
- Single-use — consumed when the link is opened, before the session is created.
- **Stored hashed.** `magicLink({ storeToken: "hashed" })` in `lib/auth.ts` writes only a hash of the token to `verification` (identifier `magic-link:<hash>`), so a database read or backup does not yield a working link; the raw token exists only in the emailed URL. This is the plugin option, not the global `verification.storeIdentifier`, because the reset-password and email-change tokens are written and looked up by Docket itself under their raw identifiers (`lib/password-setup-token.ts`, `app/actions/reset-password.ts`, `lib/email-change.ts`). Links issued before this was enabled are stored raw and stop working at deploy.
- Requesting a new link does **not** invalidate earlier ones: every request stores its own token, and each stays valid until it is used or expires. (Better Auth's magic-link plugin never looks for a previous token.)
- Rate limited, see [Rate limiting](#rate-limiting) below: **5 requests per email per 15 minutes** (Docket), plus **5 per IP per minute** on `/sign-in/magic-link` and `/magic-link/verify` (Better Auth's plugin default).
- **Unverified accounts are reset on sign-in.** If the user a magic link resolves to has `email_verified = false`, Better Auth (1.6.22 and later) deletes every `account` row of that user (the password and any Google link), deletes all their sessions, and only then sets `email_verified = true` and signs them in. A magic link proves control of the mailbox, so nothing created before that proof is trusted. Accounts Docket creates itself (setup wizard, `pnpm create:admin`, the Zammad user migration, **Add User**) are written with `email_verified = true`. The profile email change (see [Changing Your Email](#changing-your-email-profile)) also always leaves `email_verified = true`: a change that cleared it would make the user's next magic-link sign-in delete their password and Google link. `tests/better-auth-integration.test.ts` runs the real library to pin both halves of this.

### Rate limiting

Three layers, all counting in Postgres (`rate_limit_hits`, `lib/rate-limit.ts`) so limits survive restarts and are shared by every replica. Windows are fixed and aligned to the clock, so a burst straddling a boundary can reach up to twice a limit.

**1. Per IP, Better Auth's own limiter.** Its default rules are unchanged, and like every Better Auth default it is on **in production only** (`NODE_ENV=production`):

| Path | Limit |
|------|-------|
| `/sign-in/*` (password, social), `/sign-up/*`, `/change-password`, `/change-email` | 3 per 10 seconds |
| `/request-password-reset` | 3 per 60 seconds |
| `/sign-in/magic-link`, `/magic-link/verify` (the magic-link plugin's own rule) | 5 per 60 seconds |
| everything else under `/api/auth` | 100 per 10 seconds |

A refused request gets `429` with `{ "message": "Too many requests. Please try again later." }`. `lib/auth-rate-limit-storage.ts` is the `rateLimit.customStorage` that keeps these counters in `rate_limit_hits` instead of Better Auth's in-memory map (which resets on restart and is multiplied by the number of replicas). A custom storage was chosen over Better Auth's `database` storage because it needs no extra table or migration and reuses the existing prune job.

**2. Per email, Docket's `hooks.before`** (`enforceAuthPolicy` in `lib/auth-policy.ts`, constants in `AUTH_EMAIL_LIMITS`). HTTP calls only: in-process `auth.api.*` calls carry no `ctx.request` and are exempt.

| Endpoint | Limit per email (trimmed, lower-cased) |
|----------|----------------------------------------|
| `POST /sign-in/email` | 10 per 15 minutes |
| `POST /sign-in/magic-link` | 5 per 15 minutes |
| `POST /request-password-reset` | 5 per 15 minutes |

An attempt counts whether or not the account exists, and a refused one gets the same `429` (`"Too many attempts. Please try again later."`) either way, so the limit cannot be used to find out who has an account. The login, forgot-password and magic-link forms show the response's `message` as their error. Because attempts count, anyone can use up a known address's 10 password attempts and lock it out of password sign-in for the rest of the window (magic link and Google are unaffected). Disabled methods answer `403` before anything is counted.

The profile's no-SMTP email change checks the current password in-process, outside both layers above, so `changeEmailAction` has its own limit: **5 attempts per user per 15 minutes**.

**3. Which IP.** Layer 1 and the customer-facing limits (ticket form, comment, close, reopen, my-tickets send) all use one helper, `getClientIp` in `lib/client-ip.ts`. There is no setting: the app starts through `server.mjs`, which records the TCP peer of every request in a private `x-docket-peer-ip` header (replacing any client value). A peer that is not loopback or private (`127/8`, `::1`, `10/8`, `172.16/12`, `192.168/16`, `169.254/16`, `fc00::/7`, `fe80::/10`) is the client itself, and `X-Forwarded-For` is ignored, so direct access cannot be spoofed. A private peer is a reverse proxy on our own network, so `X-Forwarded-For` is read from the **right**, skipping further private proxies, and the first other address is the client (all private: the left-most entry; no header: the peer). Started without `server.mjs` (plain `next start`), production logs a warning and every caller shares one bucket, so only the per-email limits protect sign-in. `X-Real-IP` is ignored. `app/api/auth/[...all]/route.ts` copies the result into a private `x-docket-client-ip` header, replacing whatever the client sent, and `advanced.ipAddress.ipAddressHeaders` in `lib/auth.ts` tells Better Auth to read only that header, which also puts the trusted address in each session's `ip_address`. See [deployment-and-zammad-migration.md § 6.1](./deployment-and-zammad-migration.md#61-client-ip-addresses-and-rate-limits).

### Session Rules

- Database-backed sessions (stored in `session` table).
- Default TTL: **7 days** with sliding expiry — TTL resets on each authenticated request.
- A deactivated user's sessions are deleted by Docket itself when an admin deactivates them (`PATCH /api/users/[id]` and the Orbit ban action), not by Better Auth's admin plugin, whose endpoints are not reachable over HTTP (see [Better Auth Admin Plugin](#4-better-auth-admin-plugin)).
- A password reset (self-service or profile setup) and an admin-set password also end the user's sessions — see [Password Rules](#password-rules). Because of the 60-second cookie cache below, a revoked session can still be served for up to a minute.
- 60-second cookie cache (`session.cookieCache` in `lib/auth.ts`) to skip a DB round-trip on most requests — trusts a signed cookie blob for up to 60s without re-checking the DB. Sign-out (`app/actions/auth.ts`) calls `auth.api.signOut()` directly from a Server Action rather than through the HTTP route, which needs Better Auth's `nextCookies()` plugin (last in the `plugins` array in `lib/auth.ts`) to actually forward the resulting cookie-clearing headers to the browser — without it, the DB session is deleted correctly but the browser keeps a still-valid cache cookie for up to 60s, so the user appears to stay signed in until it expires on its own.

---

## 3. Roles

Roles are stored in `user.role`:

| Role | Value | How it is assigned |
|------|-------|--------------------|
| Agent | `agent` | Admin assigns in admin panel |
| Admin | `admin` | `pnpm make:admin email@...` or promoted in admin panel |

Emails are stored lower-cased, because Better Auth looks users up by lower-cased email. `pnpm create:admin`, `pnpm make:admin` and the setup wizard trim and lower-case what they are given, so `Admin@Example.com` finds (or creates) `admin@example.com`.

There is no `customer` role — customers are not users in the system. They are identified only by the email stored on each ticket.

New users who sign in via magic link or Google for the first time are auto-created with no meaningful role (`user`, the DB column default) and cannot access the agent portal until an admin assigns the `agent` or `admin` role. Password accounts don't go through this path at all — they're only ever created via `pnpm create:admin`, the setup wizard, or "Add User" in the admin panel, all of which set the role directly at creation time, so there's no "unassigned password user" state to worry about.

---

## 4. Better Auth Admin Plugin

`lib/auth.ts` registers Better Auth's admin plugin (`admin()` from `better-auth/plugins/admin`). Docket uses it for two things only: the `role`, `banned`, `ban_reason` and `ban_expires` columns it adds to `user`, and **in-process** calls from server code (today `auth.api.setUserPassword` in `POST /api/users` and `PATCH /api/users/[id]`).

**Its HTTP endpoints are refused.** The plugin exposes `/api/auth/admin/*` (`set-role`, `ban-user`, `remove-user`, `impersonate-user`, `list-users`, `revoke-user-sessions`, …) to any admin session. `enforceAuthPolicy` in `lib/auth-policy.ts` answers `403` to every path under `/admin/` when the call carries a request, i.e. arrived over HTTP; in-process `auth.api.*` calls carry none and are unaffected. The reasons: `set-role` accepts any role string, `remove-user` skips Docket's anonymization and last-admin guard, and `impersonate-user` writes no audit entry. Docket's own routes do the same jobs with those guards and an audit entry: role changes, deactivate/reactivate and delete go through `/api/users` and the Orbit actions (`app/actions/orbit-users.ts`), and both delete the user's sessions on a ban. Nothing in the app calls `authClient.admin.*`.

| Capability | How it is done in Docket |
|------------|--------------------------|
| Deactivate / reactivate a user | **Deactivate** / **Reactivate** in `/admin/users` (`PATCH /api/users/[id]`) or **Ban** / **Unban** in Orbit. Deletes the user's sessions; every session check also rejects `user.banned`. See `docs/admin-portal.md`. |
| Change a role | `/admin/users`, or **Make admin / Make agent** in Orbit. |
| Set a password | **Reset Password** in `/admin/users`, in-process through `auth.api.setUserPassword`. |
| Impersonate a user | Not available. The plugin is configured for it (`impersonationSessionDuration`, `allowImpersonatingAdmins: false`) but its endpoint is refused over HTTP and no UI calls it. |
| Revoke a user's sessions | Not available as a standalone action; they end on deactivation, on a password reset and when an admin sets a password. |

Orbit (`/orbit`, admin only) has an **Overview** and three pages: **Users** (role switch and ban), **Email** (outbox and delivery events) and **Queues** (pg-boss state). It has no session list, impersonation or session revoke.

---

## 5. Route Protection

| Route | Guard |
|-------|-------|
| `/` and `/ticket/*` | Public — no auth. Customer token validated per-request for ticket pages. |
| `/my-tickets` | Public — validates by email then sends link. |
| `/login` | Public — redirect to `/dashboard` if already signed in. |
| `/dashboard`, `/tickets/*` (agent) | Requires session with `role: agent` or `role: admin`. |
| `/admin/*` | Requires session with `role: admin`. |
| `/orbit/*` | Requires session with `role: admin`. |

---

## 6. API Auth Pattern

### Agent/Admin API Routes

Every agent/admin API route checks the session first:

```typescript
const session = await auth.api.getSession({ headers: await headers() })
if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
if (!['agent', 'admin'].includes(session.user.role)) {
  return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
}
```

### Customer API Routes

Customer-facing routes (e.g. posting a reply on a ticket) validate the customer token:

```typescript
const token = searchParams.get('token')
const ticket = await db.query.tickets.findFirst({
  where: and(eq(tickets.id, ticketId), eq(tickets.customerToken, token))
})
if (!ticket) return NextResponse.json({ error: 'Not found' }, { status: 404 })
```

---

## 7. Data Model (Auth Tables)

Managed by Better Auth:

```
user
+-- id                text PK (cuid2)
+-- email             text unique
+-- name              text
+-- email_verified    boolean default false
+-- image             text (avatar storage key, nullable)
+-- role              text  ← 'agent' | 'admin' | 'user' (DB default — no portal access)
+-- banned            boolean default false  ← surfaced as "deactivated" in the UI
+-- ban_reason        text nullable
+-- ban_expires       timestamp nullable
+-- created_at        timestamp
+-- updated_at        timestamp

session
+-- id                text PK
+-- user_id           text → user.id (cascade delete)
+-- token             text unique
+-- expires_at        timestamp
+-- ip_address        text nullable
+-- user_agent        text nullable
+-- impersonated_by   text nullable
+-- created_at / updated_at

account
+-- id                text PK
+-- user_id           text → user.id (cascade delete)
+-- provider_id       text  ← 'google' | 'magic-link' | 'credential' (password)
+-- account_id        text
+-- password           text nullable ← hashed password, only set for provider_id = 'credential'
+-- created_at / updated_at

verification
+-- id                text PK
+-- identifier        text  ← 'magic-link:<hash of the token>', 'reset-password:<token>',
|                             'change-email:<sha256 of the token>'  (indexed)
+-- value             text  ← magic link: JSON { type, email, name }; reset-password: the user id;
|                             change-email: JSON { userId, newEmail }
+-- expires_at        timestamp (magic link: 5 min from creation)
+-- created_at / updated_at

platform_settings (db/schema/settings.ts — not a Better Auth table)
+-- id                        text PK, always 'default' (single row)
+-- password_login_enabled    boolean default true
+-- magic_link_enabled        boolean default false
+-- google_login_enabled      boolean default false
+-- ...theme / appearance_mode (unrelated to auth, see docs/design-system.md)
```

`session.user_id`, `account.user_id` and `verification.identifier` are indexed (`session_user_id_idx`, `account_user_id_idx`, `verification_identifier_idx`, migration `0018`), since Postgres does not index a foreign key by itself and Better Auth looks all three up on every sign-in or reset. A fresh install has only password sign-in on; with no `platform_settings` row at all, `getPlatformSettings()` (`lib/settings.ts`) answers the same defaults.

---

## 8. Security Notes

| Concern | Mitigation |
|---------|-----------|
| Customer ticket enumeration | Per-ticket cuid2 token in URL — not guessable |
| Internal notes leak | Stripped server-side before any customer response |
| Magic link abuse | Rate limits: 5 requests per email per 15 min (Docket) and 5 per IP per minute (Better Auth); links last 5 min and are single-use — see [Rate limiting](#rate-limiting) |
| Email enumeration | Magic link always returns same response |
| Session hijacking | Database-backed sessions; token hashed in DB |
| CSRF | Better Auth handles CSRF on all POST routes |
| Token reuse | Magic links are single-use |
| Deactivated users | Sessions revoked on deactivation; every agent-session check also rejects `user.banned`, so an old cookie gets no ticket-API access (see `docs/permission-model.md`). A just-banned user can be served from the 60 s cookie cache for up to a minute |
| Disabled sign-in methods bypassed via direct API call | `lib/auth.ts`'s `hooks.before` hook (`enforceAuthPolicy` in `lib/auth-policy.ts`) rejects `/sign-in/email`, `/sign-in/magic-link`, `/sign-in/social`, `/request-password-reset` and `/reset-password` server-side when the matching `platform_settings` toggle is off — not just a hidden UI button. It also refuses the completion steps, `/magic-link/verify` and the Google callback `/callback/google`, redirecting to `/login?error=…` — see [Sign-In Method Toggles](#sign-in-method-toggles) |
| Admin-plugin endpoints used to skip Docket's guards | `enforceAuthPolicy` answers `403` to every `/admin/*` path of Better Auth over HTTP (`set-role` takes any role string, `remove-user` skips anonymization and the last-admin guard, `impersonate-user` is unaudited). In-process calls such as `auth.api.setUserPassword` are unaffected — see [Better Auth Admin Plugin](#4-better-auth-admin-plugin) |
| Magic-link tokens readable from the database | Stored hashed (`magicLink({ storeToken: "hashed" })`); the raw token exists only in the emailed link |
| Second admin minted through concurrent `/api/setup` calls | Advisory lock plus a re-check under it (`withSetupLock`, `lib/setup.ts`) — see [First-Run Setup](#first-run-setup-setup) |
| Reset-request timing reveals which emails have an account | The reset email is sent after the response (`advanced.backgroundTasks`, `lib/auth-background.ts`) — see [Password Rules](#password-rules) |
| Password brute-forcing | Per IP: Better Auth's limiter (production only), 3 sign-ins per 10 s, counted in Postgres on a trusted IP (the real connecting address, not the spoofable `X-Forwarded-For`). Per account: 10 attempts per email per 15 min, and 5 current-password checks per user per 15 min on the profile email change. 8-character minimum |
| Open password sign-up / staff email enumeration via `POST /api/auth/sign-up/email` | `lib/auth-policy.ts` rejects that path with `403` for any HTTP call (`ctx.request` set) before the endpoint runs; in-process `auth.api.signUpEmail` calls are unaffected |
| Locking out all sign-in | The settings API and UI both refuse to disable the last remaining enabled method |
| Reset link abuse | Rate limited: 5 requests per email per 15 min (Docket) and 3 per IP per minute (Better Auth); single-use; 1-hour expiry; same generic response whether or not the email exists |
| Password-setup link guessing | Token minted the same unguessable way as customer ticket tokens (`createId()`, cuid2) — see `lib/password-setup-token.ts` |
| Account takeover through a stolen session cookie | The cookie alone cannot add a password (**Set a password** needs no existing password *and* a session under 24 h old), cannot change the email (needs the new inbox, or the current password when SMTP is off), and a password reset or admin-set password ends all sessions |
| Email-change confirmation link abuse | Token is 256-bit random, stored only as a SHA-256 hash, single-use (claimed by deletion in a transaction), expires in 24 h, spent only by a POST (never by the page's GET, which mail scanners prefetch), and the old address is notified |
| Weak or published `APP_SECRET` | `lib/env.ts` refuses to load (so the web server, worker and scripts all stop) with a secret published in this repository, and logs a warning under 32 characters — see [APP_SECRET](#appsecret) |

### APP_SECRET

`APP_SECRET` signs customer ticket and my-tickets links and is the key (via `lib/crypto.ts`) that encrypts stored integration secrets (SMTP password, OAuth and Pusher secrets, webhook secrets). Better Auth also uses it as its signing secret.

- Generate one with `openssl rand -base64 36`; **32 or more random characters, unique per deployment**.
- `lib/env.ts` calls `checkAppSecret()` (`lib/app-secret.ts`) on load, and `instrumentation.ts` loads it at server start:
  - **Throws** if the value is one this repository publishes: `replace-with-at-least-32-random-characters` (`.env.example`, `.env.docker.example`) or `build-time-placeholder-secret-not-used-at-runtime` (the Dockerfile's build stage). Every process that imports `lib/env.ts` is covered: the web server, the pg-boss worker, and the tsx scripts that touch the database.
  - **Warns** (does not throw) if it is shorter than 32 characters.
  - **Skips both** while `next build` runs (`NEXT_PHASE=phase-production-build`), because the Dockerfile builds with a placeholder on purpose. The Dockerfile's `ENV APP_SECRET=…` is in the `build` stage only; the `runner` stage starts from `base`, so the image has no secret at runtime and a deploy that forgets to set one fails env validation.
- **Rotating `APP_SECRET`** signs everyone out, invalidates every existing my-tickets / ticket link, and makes encrypted integration secrets unreadable until they are re-entered in **Admin → Integrations**.

---

## Out of Scope (MVP)

- Public self-registration for any method (accounts are always script- or admin-created)
- Customer accounts with passwords
- 2FA / TOTP
- SSO / SAML
