import { isLimitStopped } from "../../wake/statuses.js";
import { dispatchOrchestrationCommand } from "./thread-control.js";
import { newCommandId } from "./ws-rpc.js";
import { isSnoozeHold } from "../../thread-snooze.js";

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

const refusal = (code, message) => Object.assign(new Error(message), { code });

/** What T3 would arm for the thread as `shellThread` shows it: `{ runId, resetAt }`, or a refusal thrown. */
function limitTarget(shellThread, { runId, onlyIfUnset }) {
  if (!shellThread) throw new Error("Thread not found in T3.");
  if (runId && shellThread.latestRunId !== runId) throw refusal("moved-on", "The thread has moved on to another run. Nothing was changed.");
  if (!isLimitStopped(shellThread)) {
    throw refusal(
      "not-limited",
      `The thread is not stopped by a usage limit (status ${shellThread.status ?? "unknown"}${shellThread.lastErrorClass ? `, ${shellThread.lastErrorClass}` : ""}). Nothing was changed.`,
    );
  }
  const resetAt = shellThread.usageLimitResetAt;
  if (typeof resetAt !== "string" || !resetAt) {
    throw refusal("no-reset-time", "T3 has no reset time for this usage limit, so it can't resume the thread on its own. Send a follow-up once the limit has reset.");
  }
  if (onlyIfUnset && shellThread.limitRecovery?.runId === shellThread.latestRunId) {
    throw refusal("already-set", "T3 already has a limit recovery set for this run. Nothing was changed.");
  }
  return { runId: shellThread.latestRunId, resetAt };
}

/**
 * `auto-resume`: arm (or with `off`, disarm) T3's own resume of a thread stopped by a usage limit.
 * The watcher's default arming passes `runId` (the run it planned for: another latest run fails with
 * `code: "moved-on"`), `onlyIfUnset` (a recovery T3 shows for the run already, e.g. the user just
 * turned it off in T3's app, fails with `code: "already-set"` instead of being overwritten) and
 * `stillWanted` (false: nothing is sent, `code: "cancelled"`). With `deps.recheck` (the thread read
 * again), all of it is checked once more right before the command goes out, once the socket is open.
 * T3 has no conditional update, so a change made in the moment between that read and the command
 * landing can still be overwritten.
 * @param {string} token
 * @param {object} shellThread the thread as the shell shows it now
 * @param {{ off?: boolean, runId?: string, onlyIfUnset?: boolean, stillWanted?: () => boolean }} [options]
 * @param {{ dispatch?: Function, recheck?: () => Promise<object> }} [deps]
 */
export async function setLimitAutoResume(token, shellThread, { off = false, runId, onlyIfUnset = false, stillWanted } = {}, deps = {}) {
  const target = limitTarget(shellThread, { runId, onlyIfUnset });
  const command = buildLimitRecoveryCommand({ threadId: shellThread.id, runId: target.runId, resetAt: target.resetAt, autoResume: !off });
  const beforeSend = async () => {
    if (stillWanted && !stillWanted()) throw refusal("cancelled", "No longer wanted. Nothing was changed.");
    if (!deps.recheck) return;
    const fresh = await deps.recheck();
    const now = limitTarget(fresh, { runId: target.runId, onlyIfUnset });
    if (now.resetAt !== target.resetAt) throw refusal("moved-on", "T3's reset time for this limit changed. Nothing was changed.");
    // An arm into a thread snoozed meanwhile (the watcher's snapshot may not show it yet): a thread on hold isn't resumed.
    if (!off && isSnoozeHold(fresh)) throw refusal("cancelled", "The thread is snoozed. Nothing was changed.");
    if (stillWanted && !stillWanted()) throw refusal("cancelled", "No longer wanted. Nothing was changed.");
  };
  const { recheck: _r, dispatch: _d, ...rest } = deps;
  const result = await (deps.dispatch ?? dispatchOrchestrationCommand)(token, command, { ...rest, beforeSend });
  return { runId: target.runId, resetAt: target.resetAt, autoResume: !off, ...(result ?? {}) };
}
