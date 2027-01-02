/**
 * Threads or workers of one repository that edit the same lines, or a worker's finished work that still conflicts with
 * what landed (lib/repo/overlap.js, lib/watcher/overlap-watch.js):
 * sent once per pair and file to the bot either one works for, while both are still at it, with an `overlaps` block. It is
 * about no run, so it supersedes nothing and each thread's own wakes go on. Never re-sent as unread: a delivery that
 * fails goes out with the watcher's next look. Sent outside the core's planner; the wake cap does not exempt it.
 */
export const kind = Object.freeze({
  status: "overlap",
  reason: "overlap",
  hint: (p) =>
    p.overlaps?.length && p.overlaps.every((o) => o.between.some((l) => l.landed))
      ? "overlap: a worker's finished work still conflicts with what landed; decide who resolves it"
      : "overlap: give the shared lines to one of the threads and tell the other to leave them, or to build on its branch",
  selfContained: true,
  readNote: () => "Complete: overlaps names the threads and the lines they both edit. No read is needed.",
  supersedesCompleted: false,
  completedStillSent: true,
  resend: "never",
  capExempt: false,
});
