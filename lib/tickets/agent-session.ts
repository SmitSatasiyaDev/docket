import type { NextRequest } from "next/server";
import { ADMIN_ROLE, AGENT_ROLE } from "@/config/platform";
import { auth } from "@/lib/auth";

/** Agent/admin session for `/api/tickets/*` routes. Those paths aren't behind
 * proxy.ts (customers hit them too, token-gated), so the x-user-* headers that
 * requireAgentFromRequest() reads are never set — check the session directly. */
export async function getTicketAgent(request: NextRequest) {
  const session = await auth.api.getSession({ headers: request.headers });
  const role = session?.user.role;
  // A banned user's older session cookie still resolves; it counts as no
  // session. (Better Auth's 60s cookie cache can still serve a just-banned user.)
  if (
    !(session?.user && (role === AGENT_ROLE || role === ADMIN_ROLE)) ||
    session.user.banned
  ) {
    return null;
  }
  return {
    id: session.user.id,
    name: session.user.name || session.user.email,
    email: session.user.email,
    role: role as string,
  };
}
