/**
 * A run's end, failed: routed as `error`, one wake per run, after the bot's settle window
 * (lib/watcher/core/settle.js). A run that stopped on the account's usage limit is sent as `limit` instead (limit.js).
 * Re-sent while unread only under the `all` resend mode.
 */
export const kind = Object.freeze({
  status: "failed",
  reason: "error",
  hint: () => "failed: inspect",
  supersedesCompleted: false,
  completedStillSent: false,
  resend: "unread",
  capExempt: false,
});
