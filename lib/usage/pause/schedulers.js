import { MAX_TIMER_MS } from "../../watcher/core/constants.js";

/**
 * When the low-usage pause (lib/usage/pause/controller.js) looks at a thread again: its timers, the
 * one-step-in-flight-per-thread rule, and the back-off after a send that was held back.
 */

/** A send held back (the user may be stepping in, a request came up) is tried again after this long. */
export const RETRY_MS = 10_000;
/** What a pause step returns when its send was held back: tried again after RETRY_MS. */
export const HELD_BACK = Symbol("held-back");

/**
 * `deps` (the controller's): nowMs, log, later(ms, fn), evaluate() (one watcher pass).
 */
export function createPauseScheduler(deps) {
  const { nowMs, log } = deps;
  /** threadIds with a usage look, a dispatch or a lookup in flight */
  const busy = new Set();
  /** threadId -> due time of a scheduled look */
  const timers = new Map();
  /** threadId -> no new send before this (ms), after one was held back */
  const backoff = new Map();
  const ready = (threadId) => !(backoff.get(threadId) > nowMs());

  function scheduleAt(threadId, dueMs) {
    if (!(dueMs > nowMs()) || timers.get(threadId) === dueMs) return;
    timers.set(threadId, dueMs);
    deps.later?.(Math.min(dueMs - nowMs() + 50, MAX_TIMER_MS), () => {
      if (timers.get(threadId) === dueMs) timers.delete(threadId);
      deps.evaluate();
    });
  }

  /** Run `fn` for a thread unless something is already in flight for it; evaluate again after. */
  function inFlight(threadId, fn) {
    if (busy.has(threadId)) return;
    busy.add(threadId);
    Promise.resolve()
      .then(fn)
      .then((r) => {
        // Held back: not again at once (that would spin), but after a short wait.
        if (r !== HELD_BACK) return;
        backoff.set(threadId, nowMs() + RETRY_MS);
        scheduleAt(threadId, nowMs() + RETRY_MS);
      })
      .catch((e) => log("pause-error", { threadId, error: e?.message ?? String(e) }))
      .finally(() => {
        busy.delete(threadId);
        deps.evaluate();
      });
  }

  return {
    scheduleAt,
    inFlight,
    ready,
    /** Something is in flight for the thread. */
    isInFlight: (threadId) => busy.has(threadId),
    /** Forget the thread's scheduled look (its pause was dropped). */
    forget: (threadId) => timers.delete(threadId),
    /** Drop the timers and back-offs of threads that are gone (see the controller's prune). */
    prune(gone) {
      for (const map of [timers, backoff]) for (const id of [...map.keys()]) if (gone(id)) map.delete(id);
    },
  };
}
