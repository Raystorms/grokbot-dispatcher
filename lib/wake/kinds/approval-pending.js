/**
 * An approval waiting, keyed by its request id, not a run. Supersedes nothing; the run's `completed` is still sent
 * after it; re-sent while unread under `input-only` and `all`, only while that request still waits, unless only the
 * user can answer it (`approval.needs: "user"`: a backend that takes no answers, e.g. a Claude Code session), which is
 * sent once and never re-sent. Several asked for close together go out as one wake that lists them all (`approvals`).
 * One a delegated helper of the thread waits on (lib/wake/helpers.js) goes out as the thread's, with `helper`.
 */
export const kind = Object.freeze({
  status: "approval-pending",
  reason: "approval",
  hint(p) {
    if (p.approval?.needs === "user") return "approval: the user decides in the session";
    // A delegated helper's (lib/wake/helpers.js): answered on this thread, as the thread's own are.
    const helper = p.helper?.threadId ? ` for the delegated helper (approve on this thread answers it)${p.helper.narrower ? "; see helper.warning" : ""}` : "";
    // Several asked for close together (lib/watcher/core/wake-blocks.js withOtherApprovals): all answered in one turn.
    if (Array.isArray(p.approvals) && p.approvals.length > 1) {
      return `approvals: decide all ${p.approvals.length} now (approve --all --decision <d>, or approve --request <id> for each)${helper}`;
    }
    return `approval: decide${helper}`;
  },
  supersedesCompleted: false,
  completedStillSent: true,
  resend: "input",
  capExempt: false,
});
