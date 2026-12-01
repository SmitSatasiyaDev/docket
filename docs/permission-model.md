# Permission Model

## Overview

Docket uses three roles. Customers are not users in the system — they are identified by email only and access tickets via tokens.

---

## Roles

| Role | Auth Required | How Assigned |
|------|---------------|--------------|
| Customer | No (token-gated) | Anyone submitting a ticket |
| Agent | Yes | Admin assigns via `/admin/users` |
| Admin | Yes | CLI (`pnpm make:admin`) or admin panel |

---

## Permission Matrix

| Action | Customer | Agent | Admin |
|--------|----------|-------|-------|
| Submit a ticket | Yes | — | — |
| View own tickets (via token) | Yes | — | — |
| Reply on own ticket | Yes | — | — |
| Close own ticket | Yes | — | — |
| Reopen own ticket | Yes | — | — |
| View all tickets | No | Yes | Yes |
| Search & filter tickets | No | Yes | Yes |
| View ticket details (any) | No | Yes | Yes |
| Reply to any ticket (public) | No | Yes | Yes |
| Add internal note | No | Yes | Yes |
| Assign ticket to agent | No | Yes | Yes |
| Change ticket status | No | Yes | Yes |
| Close any ticket | No | Yes | Yes |
| Reopen any ticket | No | Yes | Yes |
| Merge / split / link tickets | No | Yes | Yes |
| Delete ticket (spam) | No | No | Yes |
| View all users | No | No | Yes |
| Assign user role | No | No | Yes |
| Deactivate / reactivate user | No | No | Yes |
| Delete user permanently | No | No | Yes |
| Access Orbit panel | No | No | Yes |
| Manage API keys (`/admin/api-keys`) | No | No | Yes |

---

## Customer Isolation Rules

These rules must be enforced server-side — never client-side only:

1. A customer can **only access tickets that match their `customerToken`** — never by ticket ID alone.
2. A customer can **never see another customer's tickets** — even if they know the ticket ID.
3. A customer can **never see internal notes** (`is_internal = true`) — stripped from all customer API responses.
4. The `customerToken` field is **never returned** in any agent-facing or customer-listing API response.
5. The "my tickets" email only sends links for the **requesting email address** — never cross-customer.

---

## API Enforcement

### Customer Routes

Customer-facing API routes do not use Better Auth sessions. They verify the `customerToken`:

```typescript
// All customer-mutating routes require token verification
const ticket = await db.query.tickets.findFirst({
  where: and(
    eq(tickets.id, params.ticketId),
    eq(tickets.customerToken, token)
  )
})
if (!ticket) return NextResponse.json({ error: 'Not found' }, { status: 404 })
```

Return `404` (not `403`) when a token mismatch occurs — do not reveal that the ticket exists.

### Agent Routes

```typescript
const session = await auth.api.getSession({ headers: await headers() })
if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
if (!['agent', 'admin'].includes(session.user.role)) {
  return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
}
```

### Banned (deactivated) users

Better Auth's admin plugin only blocks a banned user from creating a **new** session; a session cookie issued before the ban still resolves through `auth.api.getSession`. Every place that decides "is this a valid agent session?" therefore also checks `session.user.banned` and treats a banned user exactly like a missing session, returning the same response that site already returns for one, so no caller sees a new status code:

| Place | Response for a banned user |
|-------|---------------------------|
| `getTicketAgent()` (`lib/tickets/agent-session.ts`: ticket merge, split, links) | `null`, so the route returns its usual `401` |
| Inline checks in `app/api/tickets/**` (ticket `GET`/`PATCH`/`DELETE`, `draft`, `drafts`, `custom-fields`, `tags`, `attachments`, `bulk`, `table-columns`) and `app/api/tags` | `401 { error: "Unauthorized." }` |
| `requireSession()` (`lib/authz.ts`, profile page and `app/actions/profile.ts`) | redirect to `/login`, as for no session. Within it, sensitive actions need more than a session: changing the email needs the new inbox (or the current password without SMTP), and setting a first password needs a session under 24 hours old — see `docs/authentication.md` |
| `POST /api/pusher/auth` | treated as a non-agent: `403` for `private-tickets` and `private-user-*`; ticket channels only with a valid customer token |

Routes that serve both agents and customers (`PATCH /api/tickets/[id]/close` and `reopen`, `POST /api/tickets/[id]/comments`, and the ticket channels of `/api/pusher/auth`) keep their customer-token flow unchanged. Only the agent-session branch gained the check, so a banned agent no longer qualifies as an agent: with no token they get the `401` (or `403` for Pusher) a non-agent gets, and with a valid customer token they are handled as that customer, exactly as any anonymous visitor holding the token would be.

**Remaining window:** `session.cookieCache.maxAge` is 60 seconds (`lib/auth.ts`), so `getSession` can serve a signed cookie blob from before the ban for up to 60 s without re-reading the database. Banning a user also deletes their sessions (`PATCH /api/users/[id]`, Orbit), which ends access once that cache expires. The cache is intentionally left on to avoid a database round trip on every request.

### Admin-Only Routes

```typescript
if (session.user.role !== 'admin') {
  return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
}
```

Every `/api/admin/*` handler, `GET` included, also calls `requireAdminFromRequest()` itself, on top of the proxy's admin-only rule for that prefix, so a handler stays safe if it is moved or the matcher changes (`tests/admin-api-guards.test.ts`). An agent therefore gets `403` from all of them, including `GET /api/admin/settings`, `categories`, `priorities`, `statuses`, `custom-fields`, `email-templates` and `integration-settings`. Agent-facing code does not fetch these: the agent layout receives the theme as props, and agents read ticket config through the public `GET /api/ticket-config` or server-side (`lib/ticket-config.ts`).

### Public API Routes (`app/api/v1/*`)

A fourth identity type, alongside the three above — an external caller
authenticated with an API key instead of a session or a customer token.
Managed by admins at `/admin/api-keys`; see `docs/api.md` for the API
itself. `requireApiKey()` (`lib/api-auth.ts`) verifies a hashed, non-revoked
key from the `Authorization: Bearer` header:

```typescript
const apiKey = await requireApiKey(request) // throws a 401 Response on failure
```

An active key can create tickets and read any ticket's status on this
instance — there's no per-key scoping (single-tenant, self-hosted: every
key belongs to the same instance owner). Revoking a key takes effect on
its very next request, no redeploy required.

---

## Proxy

Next.js 16 renamed `middleware.ts` to `proxy.ts`. The proxy at `proxy.ts` enforces route protection for the paths in its `config.matcher`; every other path is unguarded by the proxy.

| Path pattern | Guard |
|-------------|-------|
| `/submit`, `/ticket/*`, `/my-tickets` | Not matched — public |
| `/dashboard/*`, `/tickets/*`, `/settings/*`, `/canned-responses/*` | Redirect to `/login` if no session or not an agent/admin |
| `/admin/*`, `/orbit/*` | Same, plus redirect to `/tickets` if not admin |
| `/api/admin/*` | `401` without a session, `403` if not admin |
| Other matched `/api/*` (`stats`, `agents`, `users`, `account`, `notifications`, `canned-responses`, `customers`) | `401` without a session, `403` if not agent/admin |

A banned user is treated as signed out (redirect to `/login`, or `403` on API paths).

The proxy only handles access to routes — it does not enforce data access. All data-level checks are in the API routes.

### Identity headers

For matched paths the proxy **overwrites** `x-user-id`, `x-user-name`, `x-user-email` and `x-user-role` from the validated session, so any value the client sent is discarded. `getSessionUserFromRequest()`, `requireAgentFromRequest()` and `requireAdminFromRequest()` in `lib/authz.ts` read those headers and are therefore only safe in route handlers on proxy-matched paths. `x-user-name` and `x-user-email` are percent-encoded by the proxy (`encodeIdentityHeader()` in `lib/identity-headers.ts`) and decoded by `getSessionUserFromRequest()`, because `Headers.set()` throws on characters above U+00FF and on newlines, which would otherwise return a 500 for any user whose name is, say, "张伟" or contains an emoji. A value that is not valid percent-encoding is returned unchanged. Routes outside the matcher (for example `/api/tickets/*`, which customers also use) must not use them; they check the session directly (see `getTicketAgent()` in `lib/tickets/agent-session.ts`).

Layouts, pages and server actions use `getSessionUser()`, `requireAgent()` and `requireAdmin()` from `lib/authz.ts`. These do **not** trust the headers: they validate the session with `auth.api.getSession()` (cached for the request, served from Better Auth's cookie cache) and treat a banned user as signed out. That matters because server actions are reachable with client-chosen headers, and a page outside the matcher would otherwise believe forged `x-user-*` values.

### Orbit

`/orbit/*` (platform admin) is admin-only. It is guarded twice: the proxy matches it and redirects non-admins, and `app/(orbit)/layout.tsx` plus the Orbit server actions in `app/actions/orbit-users.ts` call `requireAdmin()`. Banning a user from Orbit also deletes that user's sessions, as `PATCH /api/users/[id]` does.

---

## Data Visibility Summary

| Data | Customer (own) | Customer (other) | Agent | Admin |
|------|---------------|-----------------|-------|-------|
| Ticket details | Visible | Never | Visible | Visible |
| Public comments | Visible | Never | Visible | Visible |
| Internal notes | Never | Never | Visible | Visible |
| Customer token | Never via API | Never | Never | Never |
| Customer email | Their own only | Never | Visible | Visible |
| Agent name | "Support Team" | — | Visible | Visible |
| Activity history | Simplified | Never | Full | Full |
