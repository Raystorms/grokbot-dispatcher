/**
 * A question waiting, keyed by its request id, not a run. Supersedes nothing; the run's `completed` is still sent
 * after it; re-sent while unread under `input-only` and `all`, only while that request still waits.
 */
export const kind = Object.freeze({
  status: "question-pending",
  reason: "question",
  hint: () => "question: answer",
  supersedesCompleted: false,
  completedStillSent: true,
  resend: "input",
  capExempt: false,
});
