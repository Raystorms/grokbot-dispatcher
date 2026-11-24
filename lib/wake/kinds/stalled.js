/**
 * Two kinds of stall share this status:
 *
 * **Pending-work stall** (lib/watcher/core/holds-tasks.js + lib/wake/derive.js): a completed run held for pending
 * work (a delegated task, a background command the agent waits on; watches alone never stall), with no activity for
 * the stall window: sent anyway, after the bot's settle window. It stands for that run's `completed` while held
 * (`supersedesCompleted`), and the `completed` is still sent if the work ends with the thread still completed (a
 * recorded `completed` covers its `stalled`).
 *
 * **Worktree stall** (lib/watcher/core/stall-worktree.js): a completed run whose worktree is still dirty and has a
 * long-running process after the worktree stall window (default 10 min). Sent AFTER `completed`, not instead of it, so
 * it supersedes nothing and no further `completed` goes out (one is already recorded). Payload adds
 * `worktreeDirty: true` and `stalledProcess: { pid, cmd, elapsedMin }`.
 *
 * Both are re-sent while unread only under the `all` resend mode. Neither kind (nor an unwoken stall) is due while the
 * thread waits on purpose until a known time (a timed sleep, a low-usage pause, a usage-limit or account reset:
 * lib/watcher/core/waits.js): its window counts from that time. The fields describe the pending-work stall.
 */
export const kind = Object.freeze({
  status: "stalled",
  reason: "stalled",
  hint: () => "stalled: check the pending work",
  supersedesCompleted: true,
  completedStillSent: true,
  resend: "unread",
  capExempt: false,
});
