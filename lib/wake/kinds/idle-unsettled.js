/**
 * Idle and unsettled for a day, once per idle spell, only when the latest run's end never reached the bot (no wake
 * about that run delivered, nor seen in its `--wait`; see deriveNotifyState's `latestRunTold`): a bot told of the turn
 * isn't woken again for it. Supersedes nothing (it comes after the run's end), but stands for that end once sent, so
 * the run's `completed` doesn't go out after it; a later run's is sent as usual. Re-sent while unread only under the
 * `all` resend mode.
 */
export const kind = Object.freeze({
  status: "idle-unsettled",
  reason: "idle",
  hint: () => "idle: settle or follow up",
  supersedesCompleted: false,
  completedStillSent: false,
  resend: "unread",
  capExempt: false,
});
