/**
 * A run's end, done: the plain status, one wake per run, after the bot's settle window (lib/watcher/core/settle.js).
 * The thread's later runs each send their own. Re-sent while unread only under the `all` resend mode.
 */
export const kind = Object.freeze({
  status: "completed",
  reason: "completed",
  hint(p) {
    // The turn ended mid-step twice in a row (lib/watcher/core/delivery.js): the nudge didn't get it going.
    if (p.earlyEnd && p.nudged) return "ended-early-again: the thread stopped mid-step after a nudge; check it";
    if (p.earlyEnd) return "ended-early: the thread stopped mid-step; continue it";
    if (p.awaiting === "plan-ready") return "plan-ready: approve or revise the plan";
    if (p.awaiting === "asked-you") return "asked-you: reply";
    if (p.result?.compaction) return "compacted: send the next step";
    if (p.merge?.outcome === "merged") return "merged: tell the user, launch the next task";
    if (p.result?.pr?.state === "MERGED") return "pr-merged: settle the thread";
    if (p.result?.pr?.checks?.failed) return "pr-checks-failed: have the thread fix them";
    if (p.result?.prUrls?.length) return "pr-ready: review and merge";
    return "completed: review the result";
  },
  supersedesCompleted: false,
  completedStillSent: false,
  resend: "unread",
  capExempt: false,
});
