/**
 * The worker side's credentials are failing (lib/watcher/auth-keeper.js): their renewal failed, or the backend refuses
 * them. Sent to every configured bot, about no thread (`threadId` null), with an `auth` block. Supersedes nothing;
 * thread wakes go on as before (while the credentials are refused none can be planned). Never re-sent as unread (there
 * is no thread to `read`): the watcher sends it again when the problem changes, and at most once per
 * AUTH_ALERT_REPEAT_MS while it lasts. Sent outside the core's planner; the wake cap neither holds nor counts it.
 */
export const kind = Object.freeze({
  status: "auth-failing",
  reason: "auth",
  hint: () => "auth: fix the credentials",
  selfContained: true,
  supersedesCompleted: false,
  completedStillSent: true,
  resend: "never",
  capExempt: true,
});
