/**
 * The end of a `merge-when-green` (lib/repo/merge-queue.js): merged, or not merged and why, sent once to the bot that
 * queued it, with a `merge` block. About the PR, not a run: `threadId` is the PR's thread when one was found (else
 * null). When the PR merged (`outcome: "merged"`) and the owning thread also sends a final or completed wake, the
 * `merge` block is folded into that wake instead of sending a separate `merge-result` (never when the merge failed).
 * Supersedes nothing; thread wakes go on as before (the settle it does sends none on its own). Never re-sent as unread:
 * a delivery that fails is tried again on the watcher's next passes, at most 5 times; delivered merges are recorded so
 * restarts or a CLI `merge` never send a second wake. Sent outside the core's planner; the wake cap neither holds nor
 * counts it.
 */
export const kind = Object.freeze({
  status: "merge-result",
  reason: "merge",
  hint(p) {
    const m = p.merge ?? {};
    // A wake group's finished merges in one wake (lib/watcher/merge-watch.js).
    if (Array.isArray(p.merges) && p.merges.length > 1) return `merged: ${p.merges.length} PRs of group ${p.group?.name ?? "?"}; tell the user, launch the next task`;
    if (m.outcome === "merged") return "merged: tell the user, launch the next task";
    if (m.outcome === "queued") return "merge-queued: GitHub's merge queue has it";
    if (m.outcome === "unknown") return "merge-unknown: check the PR with pr-status";
    return `not-merged (${m.reason ?? "unknown"}): tell the user, fix or retry`;
  },
  selfContained: true,
  supersedesCompleted: false,
  completedStillSent: true,
  resend: "never",
  capExempt: true,
});
