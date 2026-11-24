/**
 * A run's end, rolled back: one wake per run, after the bot's settle window (lib/watcher/core/settle.js). Re-sent while
 * unread only under the `all` resend mode.
 */
export const kind = Object.freeze({
  status: "rolled_back",
  reason: "rolled-back",
  hint: () => "rolled-back: inspect",
  supersedesCompleted: false,
  completedStillSent: false,
  resend: "unread",
  capExempt: false,
});
