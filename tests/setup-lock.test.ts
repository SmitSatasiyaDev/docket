import { describe, expect, it, vi } from "vitest";
import { withSetupLock } from "@/lib/setup";
import { createFakeLockClient } from "./helpers/fake-lock-client";

// POST /api/setup checks "no admin yet" and creates the admin a moment later, so
// concurrent first requests could each pass the check and create their own admin.
// withSetupLock serializes them with a Postgres transaction-scoped advisory lock.
// This fake client behaves like Postgres for that one function: the lock is held
// until the transaction callback settles, and pg_try_advisory_xact_lock answers
// false to anyone else meanwhile. The live behaviour is checked against a real
// Postgres by hand (see the PR notes); this pins the contract around it.

vi.mock("@/lib/db", () => ({ db: {}, dbClient: {} }));

describe("withSetupLock", () => {
  it("runs the work under the lock and returns its value", async () => {
    const { client, queries } = createFakeLockClient();

    const outcome = await withSetupLock(async () => "created", client);

    expect(outcome).toEqual({ locked: true, value: "created" });
    expect(queries).toHaveLength(1);
  });

  it("does not wait: a second caller gets locked: false while the first is still working, and never runs its work", async () => {
    const { client } = createFakeLockClient();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const second = vi.fn(async () => "second");

    const first = withSetupLock(async () => {
      await gate;
      return "first";
    }, client);
    // Let the first caller take the lock before the second tries.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const refused = await withSetupLock(second, client);

    expect(refused).toEqual({ locked: false });
    expect(second).not.toHaveBeenCalled();
    release();
    expect(await first).toEqual({ locked: true, value: "first" });
  });

  it("frees the lock afterwards, so a later caller can take it", async () => {
    const { client } = createFakeLockClient();

    await withSetupLock(async () => "first", client);
    const later = await withSetupLock(async () => "later", client);

    expect(later).toEqual({ locked: true, value: "later" });
  });

  it("frees the lock and passes the error on when the work throws", async () => {
    const { client } = createFakeLockClient();

    await expect(
      withSetupLock(async () => {
        throw new Error("boom");
      }, client)
    ).rejects.toThrow("boom");

    const later = await withSetupLock(async () => "later", client);
    expect(later).toEqual({ locked: true, value: "later" });
  });
});
