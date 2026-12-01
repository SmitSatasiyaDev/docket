import type { BetterAuthOptions } from "better-auth";

/** Better Auth's `advanced.backgroundTasks`: work it would otherwise await
 * before answering (today only `sendResetPassword`) runs after the response.
 *
 * Why: the reset endpoint renders, queues and audits the email only when the
 * account exists, so awaiting it made the response time reveal which addresses
 * have an account. With this, an existing and an unknown address answer in the
 * same time (apart from one verification-row write against one read).
 *
 * Better Auth catches and logs a failing task itself before handing it over, so
 * a failed email cannot surface as an unhandled rejection; the extra catch
 * covers any task that arrives uncaught.
 *
 * Caveat: this assumes a long-running Node process, which is how Docket
 * deploys (Docker, `next start`). On a serverless host the runtime may freeze
 * once the response is sent, cutting the task short; there this would have to
 * pass the promise to the platform's `waitUntil`. */
export const AUTH_BACKGROUND_TASKS: NonNullable<
  BetterAuthOptions["advanced"]
>["backgroundTasks"] = {
  handler: (task) => {
    task.catch((error: unknown) => {
      console.error("[auth] background task failed", error);
    });
  },
};
