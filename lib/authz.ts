import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";
import { ADMIN_ROLE, AGENT_ROLE } from "@/config/platform";
import { auth } from "@/lib/auth";
import { decodeIdentityHeader } from "@/lib/identity-headers";

// Direct session lookup — only use on non-middleware-protected routes (login, post-auth, landing page).
// Proxy-protected pages should use getSessionUser() instead (cached per request).
export async function getCurrentSession() {
  return auth.api.getSession({ headers: await headers() });
}

// getCurrentSession(), but bypassing Better Auth's cookieCache to re-read from
// the DB. That cache stands in for a row for 60s — including after the row is
// gone, e.g. a fresh database behind old cookies — which makes the sign-in
// guards and /post-auth disagree and bounce the browser between them forever.
export async function getVerifiedSession() {
  return auth.api.getSession({
    headers: await headers(),
    query: { disableCookieCache: true },
  });
}

export async function requireSession() {
  const session = await getCurrentSession();
  // A banned user's older session cookie still resolves; treat it as signed out.
  if (!session || session.user.banned) {
    redirect("/login");
  }
  return session;
}

export type SessionUser = {
  id: string;
  name: string;
  email: string;
  role: string;
};

// Identity for layouts, pages and server actions. Validates the real session
// instead of trusting x-user-* headers: those are only trustworthy on paths the
// proxy matched (it overwrites them), while server actions and any unmatched
// page receive whatever headers the client sent. The default cookieCache keeps
// this to a signed-cookie check, and cache() makes it one lookup per request.
// A banned user counts as no user.
export const getSessionUser = cache(async (): Promise<SessionUser | null> => {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session?.user || session.user.banned) {
    return null;
  }
  const { id, name, email, role } = session.user;
  return {
    id,
    name: name ?? "",
    email,
    role: (role as string | null | undefined) ?? "",
  };
});

export async function requireAgent(): Promise<SessionUser> {
  const user = await getSessionUser();
  if (!user) {
    redirect("/login");
  }
  if (user.role !== AGENT_ROLE && user.role !== ADMIN_ROLE) {
    redirect("/login");
  }
  return user;
}

export async function requireAdmin(): Promise<SessionUser> {
  const user = await getSessionUser();
  if (!user) {
    redirect("/login");
  }
  if (user.role !== ADMIN_ROLE) {
    redirect("/tickets");
  }
  return user;
}

// For use inside API route handlers on proxy-matched paths — the proxy always
// overwrites x-user-*, so reading them from the request object is safe there.
// Do NOT use these on a path outside proxy.ts's matcher.
export function getSessionUserFromRequest(
  request: Request
): SessionUser | null {
  const id = request.headers.get("x-user-id");
  if (!id) {
    return null;
  }
  return {
    id,
    // The proxy percent-encodes these two (see lib/identity-headers.ts).
    name: decodeIdentityHeader(request.headers.get("x-user-name") ?? ""),
    email: decodeIdentityHeader(request.headers.get("x-user-email") ?? ""),
    role: request.headers.get("x-user-role") ?? "",
  };
}

export function requireAdminFromRequest(request: Request): SessionUser {
  const user = getSessionUserFromRequest(request);
  if (!user || user.role !== ADMIN_ROLE) {
    throw new Response(JSON.stringify({ error: "Forbidden" }), { status: 403 });
  }
  return user;
}

export function requireAgentFromRequest(request: Request): SessionUser {
  const user = getSessionUserFromRequest(request);
  if (!user || (user.role !== AGENT_ROLE && user.role !== ADMIN_ROLE)) {
    throw new Response(JSON.stringify({ error: "Forbidden" }), { status: 403 });
  }
  return user;
}
