/**
 * A run's end, cancelled: routed as `interrupted`, one wake per run, after the bot's settle window
 * (lib/watcher/core/settle.js); a run that never started says so (`unstarted`). Re-sent while unread only under the
 * `all` resend mode.
 */
export const kind = Object.freeze({
  status: "cancelled",
  reason: "interrupted",
  hint: (p) => (p.unstarted ? "cancelled-unstarted: resend if still wanted" : "cancelled: decide whether to continue"),
  supersedesCompleted: false,
  completedStillSent: false,
  resend: "unread",
  capExempt: false,
});
