/**
 * Wake statuses and the run-stop facts that pick between them, shared by the watcher's planner
 * (lib/watcher/core/planning.js), the wake builders (lib/wake/result.js), the usage-limit and pause
 * code (lib/usage/) and the CLI. Pure: it reads thread fields and talks to no backend.
 */

export const TERMINAL_RUN_STATUSES = new Set([
  "completed",
  "failed",
  "interrupted",
  "cancelled",
  "rolled_back",
]);

export const APPROVAL_STATUS = "approval-pending";
/** A completed run held for a delegated task, with no activity for the stall window: sent anyway. */
export const STALLED_STATUS = "stalled";
export const QUESTION_STATUS = "question-pending";
export const IDLE_UNSETTLED_STATUS = "idle-unsettled";
/** A completed wake held for background jobs that are still running at the cap: sent anyway, marked. */
export const JOB_RUNNING_STATUS = "job-running";
/** A failed run that stopped on the account's usage limit (lib/usage/limits.js): sent as `limit`, keyed as `failed`. */
export const LIMIT_STATUS = "limit";
/** A thread asked to wrap up for low usage, compacted and waiting for the reset (lib/usage/pause/controller.js). */
export const PAUSED_STATUS = "paused-low-usage";

/** Coarse wake reason by status, for routing: `error` covers a failed end. */
const WAKE_REASONS = {
  completed: "completed",
  [STALLED_STATUS]: "stalled",
  failed: "error",
  interrupted: "interrupted",
  cancelled: "interrupted",
  rolled_back: "rolled-back",
  [QUESTION_STATUS]: "question",
  [APPROVAL_STATUS]: "approval",
  [IDLE_UNSETTLED_STATUS]: "idle",
  [JOB_RUNNING_STATUS]: "job-running",
  [LIMIT_STATUS]: "limit",
  [PAUSED_STATUS]: "paused-low-usage",
};

export function wakeReason(status) {
  return WAKE_REASONS[status] ?? String(status);
}

/**
 * The thread's latest run ended on the account's usage limit: T3 shows it `failed` with
 * `lastErrorClass: "usage_limit"` and `usageLimitResetAt` (see lib/usage/limits.js).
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
