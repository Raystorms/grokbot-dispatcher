/**
 * A held launch (lib/state/held-launch-store.js, lib/watcher/held-launch-watch.js) whose relevant usage window reset and
 * was started automatically, or failed to start: sent once directly (non-pooling) to the bot that launched it, with a
 * `heldLaunch` block. Supersedes nothing; the started thread's own wakes go on as usual. Never re-sent as unread: a
 * delivery that fails is tried again on the watcher's next passes, at most 5 times. Sent outside the core's planner;
 * the wake cap does not exempt it.
 */
export const kind = Object.freeze({
  status: "held-launch",
  reason: "held-launch",
  hint: (p) =>
    p.heldLaunch?.outcome === "started"
      ? "held-launch-started: thread is running, wait for its completion wake"
      : "held-launch-failed: inspect the error and relaunch if needed",
  selfContained: true,
  supersedesCompleted: false,
  completedStillSent: true,
  resend: "never",
  capExempt: false,
});
