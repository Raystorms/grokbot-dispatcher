import { kindOf } from "./kinds/index.js";
import { kind as approvalPending } from "./kinds/approval-pending.js";
import { kind as authFailing } from "./kinds/auth-failing.js";
import { kind as heldLaunch } from "./kinds/held-launch.js";
import { kind as idleUnsettled } from "./kinds/idle-unsettled.js";
import { kind as jobRunning } from "./kinds/job-running.js";
import { kind as limit } from "./kinds/limit.js";
import { kind as mergeResult } from "./kinds/merge-result.js";
import { kind as pausedLowUsage } from "./kinds/paused-low-usage.js";
import { kind as questionPending } from "./kinds/question-pending.js";
import { kind as stalled } from "./kinds/stalled.js";
import { kind as update } from "./kinds/update.js";

/**
 * Wake statuses and the run-stop facts that pick between them, shared by the thread state derivation
 * (lib/wake/derive.js), the watcher's planner (lib/watcher/core/planning.js), the wake builders (lib/wake/payload.js,
 * lib/wake/result.js), the usage-limit and pause code (lib/usage/) and the CLI. Pure: it reads thread fields and talks to no backend.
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

/*
 * The wake statuses, each read off its descriptor in lib/wake/kinds/, whose fields and JSDoc say what it supersedes,
 * whether a later `completed` still goes out after it and how it is re-sent. A run's own end (`completed`, `failed`,
 * `interrupted`, `cancelled`, `rolled_back`) is the plain status, one wake per run; it and `stalled` wait out the
 * bot's settle window first (lib/watcher/core/settle.js).
 */

/** An approval waiting (lib/wake/kinds/approval-pending.js). */
export const APPROVAL_STATUS = approvalPending.status;
/** A pending-work or worktree stall (lib/wake/kinds/stalled.js). */
export const STALLED_STATUS = stalled.status;
/** A question waiting (lib/wake/kinds/question-pending.js). */
export const QUESTION_STATUS = questionPending.status;
/** Idle and unsettled for a day, its run's end never told (lib/wake/kinds/idle-unsettled.js). */
export const IDLE_UNSETTLED_STATUS = idleUnsettled.status;
/** A completed wake held for background jobs still running at the cap (lib/wake/kinds/job-running.js). */
export const JOB_RUNNING_STATUS = jobRunning.status;
/** A run stopped on the account's usage limit (lib/wake/kinds/limit.js). */
export const LIMIT_STATUS = limit.status;
/** A thread paused for low usage (lib/wake/kinds/paused-low-usage.js). */
export const PAUSED_STATUS = pausedLowUsage.status;
/** The worker side's credentials failing (lib/wake/kinds/auth-failing.js). */
export const AUTH_STATUS = authFailing.status;
/** The end of a `merge-when-green` (lib/wake/kinds/merge-result.js). */
export const MERGE_STATUS = mergeResult.status;
/** A held launch started, or failed to start (lib/wake/kinds/held-launch.js). */
export const HELD_LAUNCH_STATUS = heldLaunch.status;
/** A progress file explicitly sent by its lead thread. */
export const UPDATE_STATUS = update.status;

/** Coarse wake reason by status, for routing: its descriptor's `reason` (`error` covers a failed end), else the status itself. */
export function wakeReason(status) {
  return kindOf(status)?.reason ?? String(status);
}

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
