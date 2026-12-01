import type { SetupLockClient } from "@/lib/setup";

// Stands in for the postgres-js client where lib/setup.ts's withSetupLock is
// concerned: `begin` opens a "transaction", and `pg_try_advisory_xact_lock`
// answers true to the first caller and false to everyone else until that
// caller's transaction callback settles, as Postgres does. Anything else sent
// through it throws, so it cannot silently stand in for other queries.
export function createFakeLockClient() {
  let held = false;
  const queries: string[] = [];
  const client: SetupLockClient = {
    async begin<T>(
      callback: (
        sql: (strings: TemplateStringsArray) => Promise<unknown>
      ) => Promise<T>
    ) {
      let acquiredHere = false;
      const sql = (strings: TemplateStringsArray) => {
        const text = strings.join("?");
        queries.push(text);
        if (!text.includes("pg_try_advisory_xact_lock")) {
          return Promise.reject(new Error(`unexpected query: ${text}`));
        }
        if (held) {
          return Promise.resolve([{ locked: false }]);
        }
        held = true;
        acquiredHere = true;
        return Promise.resolve([{ locked: true }]);
      };
      try {
        return await callback(sql);
      } finally {
        if (acquiredHere) {
          held = false;
        }
      }
    },
  };
  return { client, queries };
}
