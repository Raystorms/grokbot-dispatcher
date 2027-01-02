import { kindOf } from "./kinds/index.js";
import { kind as approvalPending } from "./kinds/approval-pending.js";
import { kind as authFailing } from "./kinds/auth-failing.js";
import { kind as heldLaunch } from "./kinds/held-launch.js";
import { kind as idleUnsettled } from "./kinds/idle-unsettled.js";
import { kind as jobRunning } from "./kinds/job-running.js";
import { kind as limit } from "./kinds/limit.js";
import { kind as mergeResult } from "./kinds/merge-result.js";
import { kind as overlap } from "./kinds/overlap.js";
import { kind as pausedLowUsage } from "./kinds/paused-low-usage.js";
import { kind as questionPending } from "./kinds/question-pending.js";
import { kind as stalled } from "./kinds/stalled.js";
import { kind as update } from "./kinds/update.js";

/**
 * Wake statuses, read off the wake-kind descriptors in lib/wake/kinds/. The run statuses and the run-stop facts
 * (`TERMINAL_RUN_STATUSES`, `isBusy`, `isLimitStopped`, ...) are in lib/wake/run-status.js, which loads no descriptor.
 */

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
/** Threads or workers that edit the same lines (lib/wake/kinds/overlap.js). */
export const OVERLAP_STATUS = overlap.status;
/** A progress file explicitly sent by its lead thread. */
export const UPDATE_STATUS = update.status;

/** Coarse wake reason by status, for routing: its descriptor's `reason` (`error` covers a failed end), else the status itself. */
export function wakeReason(status) {
  return kindOf(status)?.reason ?? String(status);
}
