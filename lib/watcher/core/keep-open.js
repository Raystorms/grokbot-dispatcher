import { isShellThreadSettled } from "./planning.js";
import { redactSecrets } from "../../redact.js";
import { KEEP_OPEN_MAX_TRIES, KEEP_OPEN_RETRY_MS } from "./constants.js";

/**
 * The keep-open mark (lib/sessions/thread-actions.js keepOpenThread, the thread store's `keepOpen`): a marked thread
 * its backend settled without being asked (T3 settles a thread when its pull request merges; the bot's own `settle`
 * takes the mark off first) is unsettled again, so it keeps auto-compacting and sending wakes. Only once nothing is
 * left to do for that settle: retire.js asks here (`hold`) where it would move the thread to the Settled section, so
 * the settle's final wake (finals.js) has gone out, or been decided, exactly as for any other thread, before the
 * thread is reopened. The thread then stays active (never in the Settled section), and the bot is not woken for it.
 *
 * Left settled (moved to the Settled section as usual, the mark kept for a later reopen): a thread archived in its
 * backend, one snoozed (lib/thread-snooze.js isSnoozeHold), one the user has (stepped in or taken over), one whose
 * unsettle failed KEEP_OPEN_MAX_TRIES times for that settle (tried every KEEP_OPEN_RETRY_MS), and every thread of a
 * watcher that changes no session (a dry run, or one with a folder of its own: no `deps.reopenThread`).
 * Logs: `keep-open-unsettle` (asked), `keep-open-unsettled`, `keep-open-failed`, `keep-open-gave-up`, and
 * `keep-open-skipped` (with `reason`) once per settle.
 * @param {object} ctx the core's shared context
 */
export function createKeepOpen(ctx) {
  const { deps, log, liveById, nowMs } = ctx;
  /** threadId -> { settle, tries, nextMs, busy, gaveUp, skipped }: the backend's settle being undone */
  const attempts = new Map();
  /** threadId -> retry time (ms) a re-check is scheduled for */
  const timers = new Map();

  /** Why a marked, settled thread is left settled; null when it is to be unsettled. */
  function skipReason(threadId, live) {
    if (live.archivedAt != null) return "archived";
    if (ctx.isSnoozed(threadId)) return "snoozed";
    if (ctx.stepIn.heldByUser(threadId)) return "user-has-it";
    return null;
  }

  /**
   * For retire.js partition, about a thread its backend shows settled with nothing left to do for it: true when it
   * stays active because it is being (or will soon be again) unsettled here; false to move it to the Settled section.
   * @param {{ bot: string, threadId: string, keepOpen?: boolean }} t the tracked thread
   * @param {object} live its backend's thread (settled, not deleted)
   */
  function hold(t, live) {
    if (t.keepOpen !== true || typeof deps.reopenThread !== "function") return false;
    const { threadId, bot } = t;
    // One settle of the thread (a later settle, after a reopen, is another one with its own tries).
    const settle = String(live.settledAt ?? live.settledOverride ?? "");
    let a = attempts.get(threadId);
    if (!a || a.settle !== settle) {
      a = { settle, tries: 0, nextMs: 0, busy: false, gaveUp: false, skipped: false };
      attempts.set(threadId, a);
    }
    if (a.gaveUp) return false;
    const why = skipReason(threadId, live);
    if (why) {
      if (!a.skipped) log("keep-open-skipped", { bot, threadId, reason: why });
      a.skipped = true;
      return false;
    }
    if (a.busy || nowMs() < a.nextMs) return true;
    // Another watcher owns the files: it does this (retire.js keeps the thread where it is meanwhile).
    if (!ctx.canSend()) return true;
    a.busy = true;
    a.tries += 1;
    log("keep-open-unsettle", { bot, threadId, try: a.tries });
    Promise.resolve()
      .then(() => deps.reopenThread(threadId))
      .then(
        () => {
          a.busy = false;
          // Looked at again only if the thread still shows this settle by then (the backend's update not seen yet).
          a.nextMs = nowMs() + KEEP_OPEN_RETRY_MS;
          ctx.scheduleAt(timers, threadId, a.nextMs);
          log("keep-open-unsettled", { bot, threadId });
        },
        (e) => {
          a.busy = false;
          log("keep-open-failed", { bot, threadId, try: a.tries, error: redactSecrets(e?.message ?? String(e)) });
          if (a.tries >= KEEP_OPEN_MAX_TRIES) {
            a.gaveUp = true;
            log("keep-open-gave-up", { bot, threadId, tries: a.tries });
            // Nothing more to try: the next pass moves it to the Settled section.
            ctx.evaluate();
            return;
          }
          a.nextMs = nowMs() + KEEP_OPEN_RETRY_MS;
          ctx.scheduleAt(timers, threadId, a.nextMs);
        },
      );
    return true;
  }

  /** Drop what is kept for threads that are gone (see pruneThreadCaches), and for threads no longer settled. */
  function prune(gone) {
    for (const [id, a] of [...attempts]) {
      const live = liveById.get(id);
      if (gone(id) || (!a.busy && !(live && isShellThreadSettled(live)))) attempts.delete(id);
    }
    for (const id of [...timers.keys()]) if (!attempts.has(id)) timers.delete(id);
  }

  return { hold, prune };
}
