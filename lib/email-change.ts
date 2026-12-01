import { createHash, randomBytes } from "node:crypto";
import { createId } from "@paralleldrive/cuid2";
import { eq, inArray, like } from "drizzle-orm";
import { user, verification } from "@/db/schema";
import { db } from "@/lib/db";

// Email-change confirmation tokens live in Better Auth's `verification` table,
// like lib/password-setup-token.ts, but under their own identifier prefix so
// Better Auth never reads them. The raw token only ever exists in the emailed
// link: the row is keyed by its SHA-256, so a database or backup leak cannot
// be replayed into a confirmation.

const IDENTIFIER_PREFIX = "change-email:";
export const EMAIL_CHANGE_TTL_MS = 24 * 60 * 60 * 1000;

interface PendingChange {
  newEmail: string;
  userId: string;
}

function identifierFor(token: string): string {
  return `${IDENTIFIER_PREFIX}${createHash("sha256").update(token).digest("hex")}`;
}

function parsePending(raw: string): PendingChange | null {
  try {
    const value: unknown = JSON.parse(raw);
    if (
      value &&
      typeof value === "object" &&
      typeof (value as PendingChange).userId === "string" &&
      typeof (value as PendingChange).newEmail === "string"
    ) {
      const { userId, newEmail } = value as PendingChange;
      return { userId, newEmail };
    }
  } catch {
    // A row we did not write: treat it as no request.
  }
  return null;
}

/** Drops every pending change request this user has. */
async function deleteEmailChangeTokensFor(userId: string): Promise<void> {
  const rows = await db
    .select({ id: verification.id, value: verification.value })
    .from(verification)
    .where(like(verification.identifier, `${IDENTIFIER_PREFIX}%`));
  const ids = rows
    .filter((row) => parsePending(row.value)?.userId === userId)
    .map((row) => row.id);
  if (ids.length > 0) {
    await db.delete(verification).where(inArray(verification.id, ids));
  }
}

/** Creates a single-use token for `userId` to move to `newEmail`, replacing any
 * earlier pending request of theirs. Returns the raw token for the emailed link. */
export async function createEmailChangeToken(
  userId: string,
  newEmail: string
): Promise<string> {
  await deleteEmailChangeTokensFor(userId);

  const token = randomBytes(32).toString("base64url");
  const now = new Date();
  await db.insert(verification).values({
    id: createId(),
    identifier: identifierFor(token),
    value: JSON.stringify({ userId, newEmail } satisfies PendingChange),
    expiresAt: new Date(now.getTime() + EMAIL_CHANGE_TTL_MS),
    createdAt: now,
    updatedAt: now,
  });
  return token;
}

export async function deleteEmailChangeToken(token: string): Promise<void> {
  await db
    .delete(verification)
    .where(eq(verification.identifier, identifierFor(token)));
}

/** Reads a pending request WITHOUT using it up, so the confirmation page can
 * render on a GET (mail scanners prefetch links). Null when the token is
 * unknown, already used, or expired. */
export async function getEmailChangeRequest(
  token: string
): Promise<{ newEmail: string } | null> {
  const [row] = await db
    .select({ value: verification.value, expiresAt: verification.expiresAt })
    .from(verification)
    .where(eq(verification.identifier, identifierFor(token)))
    .limit(1);
  if (!row || row.expiresAt < new Date()) {
    return null;
  }
  const pending = parsePending(row.value);
  return pending ? { newEmail: pending.newEmail } : null;
}

export type ConfirmEmailChangeResult =
  | { ok: true; newEmail: string; oldEmail: string; userId: string }
  | { ok: false; reason: "invalid" | "taken" };

function isUniqueViolation(error: unknown): boolean {
  const code = (error as { code?: string })?.code;
  const causeCode = (error as { cause?: { code?: string } })?.cause?.code;
  return code === "23505" || causeCode === "23505";
}

/** Uses the token up and moves the user to the new address, marked verified:
 * the link reached that inbox, which is what verification means. Leaves the
 * user's sessions alone. */
export async function confirmEmailChange(
  token: string
): Promise<ConfirmEmailChangeResult> {
  try {
    return await db.transaction(async (tx) => {
      // Deleting first is the single-use claim: of two concurrent requests,
      // only one gets the row back.
      const [claimed] = await tx
        .delete(verification)
        .where(eq(verification.identifier, identifierFor(token)))
        .returning();
      if (!claimed || claimed.expiresAt < new Date()) {
        return { ok: false, reason: "invalid" } as const;
      }
      const pending = parsePending(claimed.value);
      if (!pending) {
        return { ok: false, reason: "invalid" } as const;
      }

      const [target] = await tx
        .select({ id: user.id, email: user.email })
        .from(user)
        .where(eq(user.id, pending.userId))
        .limit(1);
      if (!target) {
        return { ok: false, reason: "invalid" } as const;
      }

      const [existing] = await tx
        .select({ id: user.id })
        .from(user)
        .where(eq(user.email, pending.newEmail))
        .limit(1);
      if (existing && existing.id !== target.id) {
        return { ok: false, reason: "taken" } as const;
      }

      await tx
        .update(user)
        .set({
          email: pending.newEmail,
          emailVerified: true,
          updatedAt: new Date(),
        })
        .where(eq(user.id, target.id));

      return {
        ok: true,
        newEmail: pending.newEmail,
        oldEmail: target.email,
        userId: target.id,
      } as const;
    });
  } catch (error) {
    // Lost a race for the address between the check above and the update. The
    // transaction rolled back, so the token is still usable.
    if (isUniqueViolation(error)) {
      return { ok: false, reason: "taken" };
    }
    throw error;
  }
}
