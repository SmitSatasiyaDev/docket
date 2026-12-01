"use server";

import { APIError } from "better-auth/api";
import { and, count, eq, inArray, ne } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { ADMIN_ROLE } from "@/config/platform";
import { account, session as sessionTable, user } from "@/db/schema";
import { audit } from "@/lib/audit";
import { auth } from "@/lib/auth";
import { requireSession } from "@/lib/authz";
import { db } from "@/lib/db";
import {
  createEmailChangeToken,
  deleteEmailChangeToken,
} from "@/lib/email-change";
import {
  sendEmailChangeConfirmation,
  sendEmailChangeNotice,
} from "@/lib/email-change-mail";
import { isSmtpConfigured } from "@/lib/integration-settings";
import { createPasswordSetupToken } from "@/lib/password-setup-token";
import { checkRateLimit } from "@/lib/rate-limit";
import { isSessionFresh } from "@/lib/session-freshness";
import { anonymizeUserContent } from "@/lib/user-deletion";

export interface ActionState {
  error?: string;
  /** The error is fixed by signing in again; the form offers a sign-out button. */
  reauth?: boolean;
  success?: string;
}

export async function updateNameAction(
  _state: ActionState,
  formData: FormData
): Promise<ActionState> {
  const session = await requireSession();
  const name = String(formData.get("name") ?? "").trim();

  if (!name) {
    return { error: "Name is required." };
  }
  if (name.length > 100) {
    return { error: "Name must be 100 characters or fewer." };
  }

  await db
    .update(user)
    .set({ name, updatedAt: new Date() })
    .where(eq(user.id, session.user.id));

  await audit({
    action: "profile.name_updated",
    actorEmail: session.user.email,
    actorId: session.user.id,
    description: "Updated profile name",
    entityId: session.user.id,
    entityType: "user",
    metadata: { name },
  });

  revalidatePath("/dashboard");
  revalidatePath("/dashboard/profile");
  return { success: "Name updated." };
}

export async function changeEmailAction(
  _state: ActionState,
  formData: FormData
): Promise<ActionState> {
  const current = await requireSession();
  const newEmail = String(formData.get("email") ?? "")
    .trim()
    .toLowerCase();

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail)) {
    return { error: "Enter a valid email address." };
  }

  // Read the live row: the session's copy of the email can lag by up to a
  // minute (cookie cache) after a recent change.
  const [self] = await db
    .select({ email: user.email })
    .from(user)
    .where(eq(user.id, current.user.id))
    .limit(1);
  if (!self) {
    return { error: "Account not found." };
  }
  if (self.email.toLowerCase() === newEmail) {
    return { error: "That is already your email address." };
  }

  const [existing] = await db
    .select({ id: user.id })
    .from(user)
    .where(eq(user.email, newEmail))
    .limit(1);

  if (existing && existing.id !== current.user.id) {
    return { error: "That email is already in use." };
  }

  // Never an immediate, unproven change: an unverified user's next magic-link
  // sign-in makes Better Auth delete their password and linked accounts, so the
  // new address must be proven (inbox link) or the user re-authenticated.
  if (await isSmtpConfigured()) {
    return requestEmailChangeConfirmation(
      current.user.id,
      self.email,
      newEmail
    );
  }
  return changeEmailWithPassword(
    current.user.id,
    self.email,
    newEmail,
    String(formData.get("currentPassword") ?? "")
  );
}

/** No SMTP means no inbox to prove, so the user proves who they are instead.
 * The check is Better Auth's own `verifyPassword` (server-only endpoint, reads
 * the session from the request headers and verifies against the user's
 * `credential` account) — no password handling of our own. */
async function changeEmailWithPassword(
  userId: string,
  oldEmail: string,
  newEmail: string,
  password: string
): Promise<ActionState> {
  const [credential] = await db
    .select({ id: account.id })
    .from(account)
    .where(
      and(eq(account.userId, userId), eq(account.providerId, "credential"))
    )
    .limit(1);
  if (!credential) {
    return {
      error:
        "Your account has no password, so your email can't be changed here. Set a password first (Password section below), or ask an admin to change it.",
    };
  }
  if (!password) {
    return { error: "Enter your current password to change your email." };
  }

  // verifyPassword runs in-process, so neither Better Auth's per-IP limiter nor
  // the per-email hook sees it. Without this a stolen session cookie could
  // guess the password here without limit.
  const { allowed } = await checkRateLimit({
    action: "email_change_password",
    key: userId,
    limit: 5,
    windowMinutes: 15,
  });
  if (!allowed) {
    return { error: "Too many attempts. Please try again later." };
  }

  try {
    await auth.api.verifyPassword({
      headers: await headers(),
      body: { password },
    });
  } catch (error) {
    if (error instanceof APIError) {
      return {
        error:
          error.status === "BAD_REQUEST"
            ? "Incorrect password."
            : "We couldn't verify your password. Sign out, sign back in, and try again.",
      };
    }
    throw error;
  }

  await db
    .update(user)
    .set({ email: newEmail, emailVerified: true, updatedAt: new Date() })
    .where(eq(user.id, userId));

  await audit({
    action: "profile.email_changed",
    actorEmail: oldEmail,
    actorId: userId,
    description: "Changed account email after confirming the password",
    entityId: userId,
    entityType: "user",
    metadata: { newEmail, oldEmail, via: "password" },
  });

  revalidatePath("/dashboard");
  revalidatePath("/dashboard/profile");
  return { success: "Email updated. Use the new email for future sign-ins." };
}

async function requestEmailChangeConfirmation(
  userId: string,
  oldEmail: string,
  newEmail: string
): Promise<ActionState> {
  const token = await createEmailChangeToken(userId, newEmail);
  try {
    await sendEmailChangeConfirmation(newEmail, token);
  } catch (error) {
    console.error("[email-change] could not queue the confirmation", error);
    await deleteEmailChangeToken(token);
    return {
      error: "We couldn't send the confirmation email. Try again in a moment.",
    };
  }
  try {
    await sendEmailChangeNotice(oldEmail, newEmail, "requested");
  } catch (error) {
    console.error("[email-change] could not queue the request notice", error);
  }

  await audit({
    action: "profile.email_change_requested",
    actorEmail: oldEmail,
    actorId: userId,
    description: "Requested an account email change",
    entityId: userId,
    entityType: "user",
    metadata: { newEmail, oldEmail },
  });

  return {
    success: `Check the inbox of ${newEmail} for a confirmation link. Your email changes once you open it; the link expires in 24 hours.`,
  };
}

/** For a user with no `credential` account yet (magic link or Google only):
 * mints a password-setup token and sends them into Better Auth's reset-password
 * flow. No email round-trip — they're already authenticated, so redirect.
 *
 * That makes the session the only proof of identity, so it is held to two
 * rules: the account must not already have a password (this is not a way to
 * replace one), and the session must be fresh — a cookie that has been sitting
 * on an old laptop must not be able to add a password the thief then knows. */
export async function requestPasswordSetupAction(
  _state: ActionState,
  _formData: FormData
): Promise<ActionState> {
  const session = await requireSession();

  const [credential] = await db
    .select({ id: account.id })
    .from(account)
    .where(
      and(
        eq(account.userId, session.user.id),
        eq(account.providerId, "credential")
      )
    )
    .limit(1);
  if (credential) {
    return {
      error:
        "Your account already has a password. Use Change password instead.",
    };
  }

  if (!(await isSessionFresh(session.session.createdAt))) {
    return {
      error:
        "For your security, sign in again before setting a password. Sign out, sign back in, then return here.",
      reauth: true,
    };
  }

  const token = await createPasswordSetupToken(session.user.id);
  redirect(`/reset-password?token=${token}`);
}

export async function revokeSessionAction(formData: FormData): Promise<void> {
  const current = await requireSession();
  const sessionId = String(formData.get("sessionId") ?? "");

  const [row] = await db
    .select({
      id: sessionTable.id,
      token: sessionTable.token,
      userId: sessionTable.userId,
    })
    .from(sessionTable)
    .where(eq(sessionTable.id, sessionId))
    .limit(1);

  if (!row || row.userId !== current.user.id) {
    return;
  }
  if (row.token === current.session.token) {
    return;
  }

  await db.delete(sessionTable).where(eq(sessionTable.id, sessionId));
  await audit({
    action: "profile.session_revoked",
    actorEmail: current.user.email,
    actorId: current.user.id,
    description: "Revoked an active session",
    entityId: sessionId,
    entityType: "session",
  });

  revalidatePath("/dashboard/profile");
}

export async function signOutOtherSessionsAction(): Promise<void> {
  const current = await requireSession();
  const rows = await db
    .select({ id: sessionTable.id })
    .from(sessionTable)
    .where(
      and(
        eq(sessionTable.userId, current.user.id),
        ne(sessionTable.token, current.session.token)
      )
    );

  const ids = rows.map((row) => row.id);
  if (ids.length > 0) {
    await db.delete(sessionTable).where(inArray(sessionTable.id, ids));
  }

  await audit({
    action: "profile.other_sessions_revoked",
    actorEmail: current.user.email,
    actorId: current.user.id,
    description: `Signed out ${ids.length} other session(s)`,
    entityId: current.user.id,
    entityType: "user",
    metadata: { revokedCount: ids.length },
  });

  revalidatePath("/dashboard/profile");
}

export async function deleteAccountAction(
  _state: ActionState,
  formData: FormData
): Promise<ActionState> {
  const current = await requireSession();
  const confirmEmail = String(formData.get("confirmEmail") ?? "")
    .trim()
    .toLowerCase();

  const [freshUser] = await db
    .select({ email: user.email, id: user.id })
    .from(user)
    .where(eq(user.id, current.user.id))
    .limit(1);

  if (!freshUser) {
    return { error: "Account not found." };
  }

  if (confirmEmail !== freshUser.email.toLowerCase()) {
    return { error: "Type your email address to confirm deletion." };
  }

  // The sole admin deleting themselves would leave the instance with no one
  // able to reach /admin — mirrors the same guard on demoting the last admin.
  if (current.user.role === ADMIN_ROLE) {
    const [{ total: adminCount }] = await db
      .select({ total: count() })
      .from(user)
      .where(eq(user.role, ADMIN_ROLE));
    if (Number(adminCount) <= 1) {
      return {
        error:
          "You're the only admin — promote another user to admin before deleting your account.",
      };
    }
  }

  await audit({
    action: "profile.account_deleted",
    actorEmail: freshUser.email,
    actorId: freshUser.id,
    description: "Deleted account",
    entityId: freshUser.id,
    entityType: "user",
  });

  await db.transaction(async (tx) => {
    // Same erasure semantics as the admin delete route — scrub the name
    // snapshots while the FKs still resolve, then drop the account.
    await anonymizeUserContent(tx, freshUser.id);
    await tx.delete(sessionTable).where(eq(sessionTable.userId, freshUser.id));
    await tx.delete(account).where(eq(account.userId, freshUser.id));
    await tx.delete(user).where(eq(user.id, freshUser.id));
  });

  redirect("/login");
}
