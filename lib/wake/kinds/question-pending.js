/**
 * A question waiting, keyed by its request id, not a run. Supersedes nothing; the run's `completed` is still sent
 * after it; re-sent while unread under `input-only` and `all`, only while that request still waits. One a delegated
 * helper of the thread waits on (lib/wake/helpers.js) goes out as the thread's, with `helper`.
 */
export const kind = Object.freeze({
  status: "question-pending",
  reason: "question",
  // A delegated helper's (lib/wake/helpers.js): answered on this thread, as the thread's own are.
  hint: (p) => (p?.helper?.threadId ? "question: answer for the delegated helper (answer on this thread answers it)" : "question: answer"),
  supersedesCompleted: false,
  completedStillSent: true,
  resend: "input",
  capExempt: false,
});
