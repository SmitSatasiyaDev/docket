import { APIError } from "better-auth/api";
import { and, count, eq, ne } from "drizzle-orm";
import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { ADMIN_ROLE, AGENT_ROLE } from "@/config/platform";
import { account, session, user } from "@/db/schema";
import { tickets } from "@/db/schema/tickets";
import { audit } from "@/lib/audit";
import { auth } from "@/lib/auth";
import { requireAdminFromRequest } from "@/lib/authz";
import { db } from "@/lib/db";
import { getPlatformSettings } from "@/lib/settings";
import { anonymizeUserContent } from "@/lib/user-deletion";

async function getAdminCount() {
  const [{ total }] = await db
    .select({ total: count() })
    .from(user)
    .where(eq(user.role, ADMIN_ROLE));
  return total;
}

// PATCH /api/users/[id] — update role or ban status (admin only)
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  let adminUser;
  try {
    adminUser = requireAdminFromRequest(request);
  } catch (e) {
    return e as Response;
  }

  const { id } = await params;

  const [target] = await db.select().from(user).where(eq(user.id, id)).limit(1);
  if (!target) {
    return NextResponse.json({ error: "User not found." }, { status: 404 });
  }

  let body: {
    role?: string;
    banned?: boolean;
    banReason?: string;
    password?: string;
  } = {};
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json(
      { error: "Invalid request body." },
      { status: 400 }
    );
  }

  const now = new Date();

  // Role change
  if (body.role !== undefined) {
    if (body.role !== AGENT_ROLE && body.role !== ADMIN_ROLE) {
      return NextResponse.json({ error: "Invalid role." }, { status: 400 });
    }

    // Last admin protection: cannot demote the only admin
    if (target.role === ADMIN_ROLE && body.role !== ADMIN_ROLE) {
      const adminCount = await getAdminCount();
      if (adminCount <= 1) {
        return NextResponse.json(
          {
            error: "Cannot demote the last admin. Promote another user first.",
          },
          { status: 422 }
        );
      }
    }

    await db
      .update(user)
      .set({ role: body.role, updatedAt: now })
      .where(eq(user.id, id));

    await audit({
      action: "user.role_updated",
      actorEmail: adminUser.email,
      actorId: adminUser.id,
      description: `Role changed for ${target.email}: ${target.role} → ${body.role}`,
      entityId: id,
      entityType: "user",
      metadata: { from: target.role, to: body.role, targetEmail: target.email },
    });

    return NextResponse.json({ ok: true });
  }

  // Ban / unban
  if (body.banned !== undefined) {
    // Cannot ban yourself
    if (id === adminUser.id && body.banned) {
      return NextResponse.json(
        { error: "You cannot ban yourself." },
        { status: 422 }
      );
    }

    await db
      .update(user)
      .set({
        banned: body.banned,
        banReason: body.banned ? (body.banReason ?? null) : null,
        updatedAt: now,
      })
      .where(eq(user.id, id));

    // Revoke all active sessions on ban
    if (body.banned) {
      await db.delete(session).where(eq(session.userId, id));
    }

    await audit({
      action: body.banned ? "user.banned" : "user.unbanned",
      actorEmail: adminUser.email,
      actorId: adminUser.id,
      description: body.banned
        ? `Banned ${target.email}${body.banReason ? `: ${body.banReason}` : ""}`
        : `Unbanned ${target.email}`,
      entityId: id,
      entityType: "user",
      metadata: {
        targetEmail: target.email,
        banReason: body.banned ? (body.banReason ?? null) : null,
      },
    });

    return NextResponse.json({ ok: true });
  }

  // Admin-set password (no old password required)
  if (body.password !== undefined) {
    const settings = await getPlatformSettings();
    if (!settings.passwordLoginEnabled) {
      return NextResponse.json(
        { error: "Password sign-in is disabled." },
        { status: 403 }
      );
    }

    try {
      await auth.api.setUserPassword({
        headers: request.headers,
        body: { userId: id, newPassword: body.password },
      });
    } catch (e) {
      if (e instanceof APIError) {
        return NextResponse.json(
          { error: e.message },
          { status: e.statusCode }
        );
      }
      return NextResponse.json(
        { error: "Failed to set password." },
        { status: 500 }
      );
    }

    // setUserPassword rewrites the hash but leaves every session alive, and the
    // usual reason for an admin reset is a suspected takeover. End the target's
    // sessions; if the admin set their OWN password, keep the one they are using.
    let keepToken: string | undefined;
    if (id === adminUser.id) {
      const current = await auth.api.getSession({ headers: request.headers });
      keepToken = current?.session.token;
    }
    await db
      .delete(session)
      .where(
        keepToken
          ? and(eq(session.userId, id), ne(session.token, keepToken))
          : eq(session.userId, id)
      );

    await audit({
      action: "user.password_set_by_admin",
      actorEmail: adminUser.email,
      actorId: adminUser.id,
      description: `Password set for ${target.email} by ${adminUser.email}`,
      entityId: id,
      entityType: "user",
      metadata: { targetEmail: target.email },
    });

    return NextResponse.json({ ok: true });
  }

  return NextResponse.json(
    { error: "No valid field to update." },
    { status: 400 }
  );
}

// DELETE /api/users/[id] — hard delete user (admin only)
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  let adminUser;
  try {
    adminUser = requireAdminFromRequest(request);
  } catch (e) {
    return e as Response;
  }

  const { id } = await params;

  const [target] = await db.select().from(user).where(eq(user.id, id)).limit(1);
  if (!target) {
    return NextResponse.json({ error: "User not found." }, { status: 404 });
  }

  // Last admin protection
  if (target.role === ADMIN_ROLE) {
    const adminCount = await getAdminCount();
    if (adminCount <= 1) {
      return NextResponse.json(
        { error: "Cannot delete the last admin." },
        { status: 422 }
      );
    }
  }

  // Hard delete is the erasure path — deactivation (PATCH { banned: true })
  // is what off-boarding should use, since it keeps ticket history readable.
  // Anonymize first: the name snapshots are keyed on FKs that this delete
  // nulls out, so they're unreachable once the user row is gone.
  await db.transaction(async (tx) => {
    await anonymizeUserContent(tx, id);

    // Unassign tickets
    await tx
      .update(tickets)
      .set({ assignedAgentId: null, updatedAt: new Date() })
      .where(eq(tickets.assignedAgentId, id));

    // Delete sessions, accounts, then user (cascade handles sessions + accounts too, but explicit is clearer)
    await tx.delete(session).where(eq(session.userId, id));
    await tx.delete(account).where(eq(account.userId, id));
    await tx.delete(user).where(eq(user.id, id));
  });

  await audit({
    action: "user.deleted",
    actorEmail: adminUser.email,
    actorId: adminUser.id,
    description: `Deleted user ${target.email}`,
    entityId: id,
    entityType: "user",
    metadata: { email: target.email, role: target.role, anonymized: true },
  });

  return NextResponse.json({ ok: true });
}
