import { PgBoss } from "pg-boss";
import { afterEach, describe, expect, it, vi } from "vitest";

// pg-boss re-emits every internal failure (the instance heartbeat, the queue
// cache refresh, a lost connection) as an "error" event on the PgBoss object.
// Node throws when an "error" event has no listener, so a web process that
// creates a PgBoss without one dies on the first database blip. The worker
// attaches a listener; this pins the same for the web-side instance created by
// getBoss(). Nothing here opens a database connection: start() is stubbed.

vi.mock("@/lib/worker/ensure-queues", () => ({
  ensureJobQueues: vi.fn(async () => undefined),
}));

describe("getBoss (web-side pg-boss instance)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("has an error listener before start() runs, so a pg-boss error does not throw", async () => {
    let started: PgBoss | undefined;
    let errorListenersAtStart = -1;
    vi.spyOn(PgBoss.prototype, "start").mockImplementation(function (
      this: PgBoss
    ) {
      started = this;
      errorListenersAtStart = this.listenerCount("error");
      return Promise.resolve(this);
    });
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);

    const { getBoss } = await import("@/lib/worker/enqueue");
    const instance = await getBoss();

    expect(started).toBe(instance);
    expect(errorListenersAtStart).toBeGreaterThan(0);
    expect(() =>
      instance.emit("error", new Error("heartbeat failed"))
    ).not.toThrow();
    expect(consoleError).toHaveBeenCalled();
  });
});
