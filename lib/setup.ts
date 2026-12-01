import { eq, isNotNull } from "drizzle-orm";
import { cache } from "react";
import { ADMIN_ROLE } from "@/config/platform";
import { user } from "@/db/schema";
import { platformSettings } from "@/db/schema/settings";
import { db, dbClient } from "@/lib/db";

/** Whether any admin exists — the signal gating the unauthenticated bootstrap
 * paths, which self-disable the moment one does, so they can never mint a second
 * admin on a live install. Not the same as "the wizard is done" (see
 * isSetupComplete). Memoized per-request so every call site shares one query. */
export const hasAdminUser = cache(queryHasAdminUser);

/** The same question without the per-request memo. Use it wherever the answer
 * may have changed since an earlier call, i.e. when re-checking under
 * `withSetupLock`. */
export async function queryHasAdminUser(): Promise<boolean> {
  const [existing] = await db
    .select({ id: user.id })
    .from(user)
    .where(eq(user.role, ADMIN_ROLE))
    .limit(1);
  return Boolean(existing);
}

/** Arbitrary constant naming the advisory lock; every Docket process must use
 * the same one. */
const SETUP_LOCK_KEY = 7_316_240_001;

/** The slice of the postgres-js client `withSetupLock` uses, so a test can
 * stand in for it. */
export interface SetupLockClient {
  begin<T>(
    callback: (
      sql: (
        strings: TemplateStringsArray,
        ...values: unknown[]
      ) => Promise<unknown>
    ) => Promise<T>
  ): Promise<T>;
}

/** Runs `work` while holding a database-wide lock, so that "no admin yet,
 * create one" cannot run twice at once, even across several app processes.
 * Returns `{ locked: false }` without running `work` if another caller holds
 * the lock.
 *
 * It is a transaction-scoped advisory lock (`pg_try_advisory_xact_lock`) on a
 * transaction that does nothing else. Postgres drops the lock when that
 * transaction ends, however it ends (done, thrown, connection lost), so a
 * failure can never leave it stuck on a pooled connection, which a
 * session-level `pg_advisory_lock` could if its unlock call failed. `work` runs
 * on other pool connections, including Better Auth's own writes inside
 * `auth.api.signUpEmail`; they never ask for this lock, and the lock holds no
 * row locks, so nothing waits on anything else and there is no deadlock.
 *
 * It does not wait (`try_`): a caller that loses gets `locked: false` at once
 * rather than parking a pool connection, so a burst of requests on a fresh
 * install cannot use up the pool the winner needs to finish. */
export async function withSetupLock<T>(
  work: () => Promise<T>,
  client: SetupLockClient = dbClient as unknown as SetupLockClient
): Promise<{ locked: true; value: T } | { locked: false }> {
  return await client.begin(async (sql) => {
    const rows =
      (await sql`select pg_try_advisory_xact_lock(${SETUP_LOCK_KEY}) as locked`) as {
        locked: boolean;
      }[];
    if (!rows[0]?.locked) {
      return { locked: false } as const;
    }
    return { locked: true, value: await work() } as const;
  });
}

/** Whether the wizard actually finished — `setup_completed_at` stamped by its
 * last step. An admin existing isn't enough: the account is created a step
 * earlier, so reloading /setup mid-wizard must resume it, not bounce to /login. */
export const isSetupComplete = cache(async (): Promise<boolean> => {
  const [existing] = await db
    .select({ id: platformSettings.id })
    .from(platformSettings)
    .where(isNotNull(platformSettings.setupCompletedAt))
    .limit(1);
  return Boolean(existing);
});
