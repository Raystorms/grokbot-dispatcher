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
 * Each wake status below says (a) whether it supersedes an earlier `completed` for the same (threadId,
 * runId), (b) whether a later `completed` is still sent after it and (c) how it is re-sent. Unless it says
 * otherwise, a wake the bot hasn't `read` since is re-sent (lib/watcher/core/resends.js) as far as the bot's
 * `resend` mode allows (lib/wake/policy.js): under the default `input-only` only `question-pending` and
 * `approval-pending` are, under `all` every wake ("re-sent while unread" below), under `off` none. A run's own
 * end (`completed`, `failed`, `interrupted`, `cancelled`, `rolled_back`) is the plain status, one wake per run;
 * it and `stalled` wait out the bot's settle window first (lib/watcher/core/settle.js).
 */

/**
 * An approval waiting, keyed by its request id, not a run: (a) supersedes nothing, (b) the run's `completed`
 * is still sent after it, (c) re-sent while unread, unless only the user can answer it (`approval.needs: "user"`:
 * a backend that takes no answers, e.g. a Claude Code session), which is sent once and never re-sent.
 */
export const APPROVAL_STATUS = "approval-pending";
/**
 * Two kinds of stall share this status:
 *
 * **Pending-work stall** (lib/watcher/core/holds-tasks.js + lib/wake/derive.js): a completed run held for pending
 * work (a delegated task, a background command the agent waits on; watches alone never stall), with no
 * activity for the stall window: sent anyway. (a) It stands for that run's `completed` while held, (b) the
 * `completed` is still sent if the work ends with the thread still completed (a recorded `completed` covers
 * its `stalled`), (c) re-sent while unread.
 *
 * **Worktree stall** (lib/watcher/core/stall-worktree.js): a completed run whose worktree is still dirty and
 * has a long-running process after the worktree stall window (default 10 min). Sent AFTER `completed` (not
 * instead of it). (a) Does not supersede `completed`, (b) no further `completed` goes out (one is already
 * recorded), (c) re-sent while unread. Payload adds `worktreeDirty: true` and `stalledProcess: { pid, cmd,
 * elapsedMin }`.
 *
 * Neither kind (nor an unwoken stall) is due while the thread waits on purpose until a known time (a timed sleep, a
 * low-usage pause, a usage-limit or account reset: lib/watcher/core/waits.js): its window counts from that time.
 */
export const STALLED_STATUS = "stalled";
/**
 * A question waiting, keyed by its request id, not a run: (a) supersedes nothing, (b) the run's `completed`
 * is still sent after it, (c) re-sent while unread.
 */
export const QUESTION_STATUS = "question-pending";
/**
 * Idle and unsettled for a day, once per idle spell, only when the latest run's end never reached the bot (no wake
 * about that run delivered, nor seen in its `--wait`; see deriveNotifyState's `latestRunTold`): a bot told of the
 * turn isn't woken again for it. (a) Supersedes nothing (it comes after the run's end, and stands for it once sent),
 * (b) a later run's `completed` is sent as usual, (c) re-sent while unread.
 */
export const IDLE_UNSETTLED_STATUS = "idle-unsettled";
/**
 * A completed wake held for background jobs that are still running at the cap: sent anyway, marked. (a) It
 * does not supersede the run's `completed`, (b) which is sent (with `jobs`) once they end, (c) re-sent while
 * unread, and repeated once per cap length while the jobs run (`job-running:<runId>#<n>`).
 */
export const JOB_RUNNING_STATUS = "job-running";
/**
 * A failed run that stopped on the account's usage limit (t3: lib/backend/t3/limits.js): sent as `limit`, keyed as
 * `failed`. (a) It is that run's end (no `completed` to supersede), (b) the resumed run's `completed` is
 * sent as usual, (c) re-sent while unread. Under the `act` wake policy one T3 resumes by itself (`autoResume`, a
 * `resumeAt` ahead) is not sent: it is folded into the resumed run's wake (`foldedEnds`), and sent after all,
 * with `resumeMissed: true`, if the thread hasn't resumed 15 minutes after `resumeAt` (lib/watcher/core/notices.js).
 */
export const LIMIT_STATUS = "limit";
/**
 * A thread asked to wrap up for low usage, compacted and waiting for the reset (lib/watcher/core/pause/controller.js).
 * (a) It supersedes the paused run's `completed` and the compaction's (`covers`), (b) neither is sent after
 * it; the resumed run's is, (c) re-sent while unread. Under the `act` wake policy one with a `resumeAt` ahead is not
 * sent: it is folded into the resumed run's wake (`foldedEnds`), and sent after all, with `resumeMissed: true`, if
 * the thread hasn't resumed 15 minutes after `resumeAt` (lib/watcher/core/notices.js).
 */
export const PAUSED_STATUS = "paused-low-usage";
/*
 * `user-stepped-in` is retired: the user typing in a bot's thread (lib/takeover.js) pauses it silently, its wakes held
 * (recorded, not sent) until `handback`. No wake of that status is sent any more.
 */

/**
 * The worker side's credentials are failing (lib/watcher/auth-keeper.js): their renewal failed, or the
 * backend refuses them. Sent to every configured bot, about no thread (`threadId` null), with an `auth`
 * block. (a) Supersedes nothing, (b) thread wakes go on as before (while the credentials are refused none
 * can be planned), (c) never re-sent as unread (there is no thread to `read`): the watcher sends it again
 * when the problem changes, and at most once per AUTH_ALERT_REPEAT_MS while it lasts.
 */
export const AUTH_STATUS = "auth-failing";

/**
 * The end of a `merge-when-green` (lib/repo/merge-queue.js): merged, or not merged and why, sent once to the bot that
 * queued it, with a `merge` block. About the PR, not a run: `threadId` is the PR's thread when one was found (else
 * null). When the PR merged (`outcome: "merged"`) and the owning thread also sends a final or completed wake, the
 * `merge` block is folded into that wake instead of sending a separate `merge-result` (never when the merge failed).
 * (a) Supersedes nothing, (b) thread wakes go on as before (the settle it does sends none on its own), (c) never
 * re-sent as unread: a delivery that fails is tried again on the watcher's next passes, at most 5 times; delivered
 * merges are recorded so restarts or a CLI `merge` never send a second wake.
 */
export const MERGE_STATUS = "merge-result";

/**
 * A held launch (lib/state/held-launch-store.js, lib/watcher/held-launch-watch.js) whose relevant usage
 * window reset and was started automatically, or failed to start: sent once directly (non-pooling)
 * to the bot that launched it, with a `heldLaunch` block. (a) Supersedes nothing, (b) the started
 * thread's own wakes go on as usual, (c) never re-sent as unread: a delivery that fails is tried
 * again on the watcher's next passes, at most 5 times.
 */
export const HELD_LAUNCH_STATUS = "held-launch";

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
  [AUTH_STATUS]: "auth",
  [MERGE_STATUS]: "merge",
  [HELD_LAUNCH_STATUS]: "held-launch",
};

export function wakeReason(status) {
  return WAKE_REASONS[status] ?? String(status);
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
