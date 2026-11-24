/**
 * A thread asked to wrap up for low usage, compacted and waiting for the reset (lib/watcher/core/pause/controller.js).
 * It supersedes the paused run's `completed` and the compaction's (`covers`); neither is sent after it, the resumed
 * run's is. Re-sent while unread only under the `all` resend mode. Under the `act` wake policy one with a `resumeAt` ahead is
 * not sent: it is folded into the resumed run's wake (`foldedEnds`), and sent after all, with `resumeMissed: true`, if
 * the thread hasn't resumed 15 minutes after `resumeAt` (lib/watcher/core/notices.js).
 */
export const kind = Object.freeze({
  status: "paused-low-usage",
  reason: "paused-low-usage",
  hint(p) {
    if (p.resumeMissed) return "paused: resume missed, resume the thread";
    return `paused${pausedWhy(p)}: ${p.resumeAt ? `resumes at ${p.resumeAt}` : "resumes when usage recovers"}`;
  },
  supersedesCompleted: true,
  completedStillSent: false,
  resend: "unread",
  capExempt: false,
});

/** Which window and threshold paused the thread: ` (weekly under 2%)`; empty when unknown. */
function pausedWhy(p) {
  return p.pauseWindow && Number.isFinite(p.pauseAt) ? ` (${p.pauseWindow} under ${p.pauseAt}%)` : "";
}
