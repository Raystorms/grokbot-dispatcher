/**
 * The run-status facts of a thread: which statuses are terminal or busy, whether a run is going or queued, and the
 * usage-limit stop facts. Shared by the wake statuses (lib/wake/statuses.js), the thread state derivation, the watcher's
 * planner, the backends and the CLI. Pure, and a leaf: it reads thread fields, talks to no backend and imports nothing,
 * so a command that only needs these loads none of the wake-kind descriptors that statuses.js reads.
 */

export const TERMINAL_RUN_STATUSES = new Set([
  "completed",
  "failed",
  "interrupted",
  "cancelled",
  "rolled_back",
]);

/** Thread statuses of a run going (or about to). */
export const BUSY_RUN_STATUSES = new Set(["preparing", "starting", "running", "waiting", "queued"]);

/**
 * The thread has a run going (or about to): its active run, its latest run's status, or (T3's `activityRunStatus`, when the
 * shell has it) any run not ended yet, which may be one before the latest: preparing, starting, running, or `waiting`
 * on an approval, a question or another thread. A run that ended with background work out is `completed`, not this.
 */
export const isBusy = (live) => isRunning(live) || isQueued(live);

/** A follow-up is queued, waiting to start: the latest run's status, or T3's `activityRunStatus`. */
export const isQueued = (live) => live.status === "queued" || live.activityRunStatus === "queued";

/** Thread statuses of a run going now (`queued` is a follow-up still waiting to start). */
const RUNNING_STATUSES = new Set([...BUSY_RUN_STATUSES].filter((s) => s !== "queued"));

/** The thread has a run going now (isBusy without a follow-up only queued): its active run, its latest run's status or T3's `activityRunStatus`. */
export const isRunning = (live) => live.activeRunId != null || RUNNING_STATUSES.has(live.status) || RUNNING_STATUSES.has(live.activityRunStatus);

/**
 * The thread's latest run ended on the account's usage limit: T3 shows it `failed` with
 * `lastErrorClass: "usage_limit"` and `usageLimitResetAt` (see lib/backend/t3/limits.js).
 */
export function isLimitStopped(shellThread) {
  return shellThread?.status === "failed" && shellThread.lastErrorClass === "usage_limit" && Boolean(shellThread.latestRunId);
}

/** T3 will resume this stop on its own: its `limitRecovery` is armed for that run and reset time. */
export function limitAutoResumeArmed(shellThread) {
  const r = shellThread?.limitRecovery;
  return Boolean(r?.autoResume) && r.runId === shellThread.latestRunId && r.resetAt === shellThread.usageLimitResetAt;
}

/**
 * Run `runId` ended on the account's usage limit, read from the thread projection: its `error` turn
 * item has `failure.class: "usage_limit"`. `resetAt` is the failure's (null if none); `autoResume`
 * whether T3's `limitRecovery` is armed for that run and reset time. Else null.
 */
export function runLimitStop(projection, runId) {
  const items = projection?.turnItems ?? [];
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it?.type !== "error" || it.runId !== runId || it.failure?.class !== "usage_limit") continue;
    const resetAt = typeof it.failure.resetAt === "string" ? it.failure.resetAt : null;
    const r = projection?.thread?.limitRecovery;
    return { resetAt, autoResume: Boolean(r?.autoResume) && r.runId === runId && r.resetAt === resetAt };
  }
  return null;
}
