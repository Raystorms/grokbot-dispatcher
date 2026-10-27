import { isLimitStopped, LIMIT_STATUS, limitAutoResumeArmed } from "./notify-state.js";
import { dispatchOrchestrationCommand } from "./thread-control.js";
import { newCommandId } from "./ws-rpc.js";

export { isLimitStopped, LIMIT_STATUS, limitAutoResumeArmed };

/**
 * Usage-limit stops, as T3 reports them (checked against the T3 desktop server bundle on this machine and
 * its state database): a run that hits the account's limit ends `failed`, with an `error` turn item
 * whose `failure` is `{ class: "usage_limit", code, message, resetAt }`. The shell thread then shows
 * `status: "failed"`, `lastErrorClass: "usage_limit"` and `usageLimitResetAt` (the failure's
 * `resetAt`, ISO, when the provider gave one).
 *
 * T3 resumes such a thread itself once it is armed: `thread.metadata.update` with
 * `limitRecovery: { runId, resetAt, autoResume: true }` (runId the failed run, resetAt exactly the
 * thread's `usageLimitResetAt`). The server's UsageLimitRecoveryWorker then sends
 * "Continue where you left off." (createdBy "user", creationSource "server") once the reset time has
 * passed. T3 refuses to arm anything but the thread's latest run failed on a usage limit, with no
 * question or approval pending. T3's own settings `autoResumeLimitedThreads` (and
 * `snoozeLimitedThreads`) arm every limited thread; both are off by default.
 */

export const USAGE_LIMIT_CLASS = "usage_limit";

export function buildLimitRecoveryCommand({ threadId, runId, resetAt, autoResume }) {
  return {
    type: "thread.metadata.update",
    commandId: newCommandId(),
    threadId,
    limitRecovery: { runId, resetAt, autoResume: Boolean(autoResume) },
  };
}

/**
 * `auto-resume`: arm (or with `off`, disarm) T3's own resume of a thread stopped by a usage limit.
 * @param {string} token
 * @param {object} shellThread the thread as the shell shows it now
 * @param {{ off?: boolean }} [options]
 */
export async function setLimitAutoResume(token, shellThread, { off = false } = {}, deps = {}) {
  if (!shellThread) throw new Error("Thread not found in T3.");
  if (!isLimitStopped(shellThread)) {
    const err = new Error(
      `The thread is not stopped by a usage limit (status ${shellThread.status ?? "unknown"}${shellThread.lastErrorClass ? `, ${shellThread.lastErrorClass}` : ""}). Nothing was changed.`,
    );
    err.code = "not-limited";
    throw err;
  }
  const resetAt = shellThread.usageLimitResetAt;
  if (typeof resetAt !== "string" || !resetAt) {
    const err = new Error("T3 has no reset time for this usage limit, so it can't resume the thread on its own. Send a follow-up once the limit has reset.");
    err.code = "no-reset-time";
    throw err;
  }
  const command = buildLimitRecoveryCommand({ threadId: shellThread.id, runId: shellThread.latestRunId, resetAt, autoResume: !off });
  const result = await (deps.dispatch ?? dispatchOrchestrationCommand)(token, command, deps);
  return { runId: shellThread.latestRunId, resetAt, autoResume: !off, ...(result ?? {}) };
}
