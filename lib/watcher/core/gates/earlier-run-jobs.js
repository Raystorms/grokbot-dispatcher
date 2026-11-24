/**
 * An earlier run's end, the thread has moved on, and jobs it started still run (holds-jobs.js earlierRunJobCheck, which
 * starts the look): the newer run's end is the wake (held for those jobs), so this one is recorded `jobs-pending`, not
 * sent, and listed in the thread's next wake (`fold`). While the look runs: left unrecorded, logging nothing.
 */
export const gate = Object.freeze({
  name: "earlier-run-jobs",
  check(_item, view) {
    const earlier = view.earlierRunJobs();
    if (earlier === "wait") return { event: null, outcome: null };
    if (earlier === "drop") return { event: "hold-background-jobs", fields: { dropped: true }, fold: true, outcome: "jobs-pending" };
    return null;
  },
});
