import { eq } from "drizzle-orm";
import { ADMIN_ROLE, AGENT_ROLE } from "@/config/platform";
import { user } from "@/db/schema";
import { db } from "@/lib/db";

/** Whether `agentId` may be assigned a ticket: an existing user who is an agent
 * or admin and is not banned (deactivated). The agent picker already lists only
 * such users, so this is what stops a hand-made request assigning anyone else. */
export async function isAssignableAgent(agentId: string): Promise<boolean> {
  const [agent] = await db
    .select({ role: user.role, banned: user.banned })
    .from(user)
    .where(eq(user.id, agentId))
    .limit(1);
  return (
    Boolean(agent) &&
    !agent.banned &&
    (agent.role === AGENT_ROLE || agent.role === ADMIN_ROLE)
  );
}
