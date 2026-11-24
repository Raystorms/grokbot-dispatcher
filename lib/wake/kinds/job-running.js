/**
 * A completed wake held for background jobs that are still running at the cap: sent anyway, marked. It does not
 * supersede the run's `completed`, which is sent (with `jobs`) once they end. Re-sent while unread only under the `all`
 * resend mode, and repeated once per cap length while the jobs run (`job-running:<runId>#<n>`).
 */
export const kind = Object.freeze({
  status: "job-running",
  reason: "job-running",
  hint: () => "jobs-running: wait for the jobs",
  supersedesCompleted: false,
  completedStillSent: true,
  resend: "unread",
  capExempt: false,
});
