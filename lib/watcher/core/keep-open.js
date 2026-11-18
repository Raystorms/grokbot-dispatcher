import { isShellThreadSettled } from "./planning.js";
import { redactSecrets } from "../../redact.js";
import { HELD_STATES } from "../../state/takeover-store.js";
import { KEEP_OPEN_MAX_TRIES, KEEP_OPEN_RETRY_MS } from "./constants.js";

/**
 * The keep-open mark (lib/sessions/thread-actions.js keepOpenThread, the thread store's `keepOpen`): a marked thread
 * its backend settled without being asked (T3 settles a thread when its pull request merges; the bot's own `settle`
 * takes the mark off first) is unsettled again, so it keeps auto-compacting and sending wakes. Only once nothing is
 * left to do for that settle: retire.js asks here (`hold`) where it would move the thread to the Settled section, so
 * the settle's final wake (finals.js) has gone out, or been decided, exactly as for any other thread, before the
 * thread is reopened. The thread then stays active (never in the Settled section), and the bot is not woken for it.
 *
 * The mark is read again from the store right before the unsettle and right after it (`deps.isKeptOpen`): a `settle`
 * of the bot's that took it off meanwhile wins, and one that landed while the unsettle was on its way is made again
 * (`deps.settleThread`; log: `keep-open-resettled`).
 *
 * Left settled (moved to the Settled section as usual, the mark kept for a later reopen): a thread archived in its
 * backend, one snoozed (lib/thread-snooze.js isSnoozeHold), one the user has taken over or stepped in on (its takeover
 * entry), one whose settle KEEP_OPEN_MAX_TRIES unsettles didn't undo (failed, or the thread still showing that settle
 * after them; tried every KEEP_OPEN_RETRY_MS), and every thread of a watcher that changes no session (a dry run, or one
 * with a folder of its own: no `deps.reopenThread`). While a new user message in it is still being classified, or
 * takeover.json can't be read, it waits (stays active, settled) until that is known.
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
  /** The store's mark as it is now (the pass's list may be a moment old). */
  const markedNow = (threadId, fallback) => {
    if (typeof deps.isKeptOpen !== "function") return fallback;
    try {
      return deps.isKeptOpen(threadId) === true;
    } catch {
      return fallback;
    }
  };

  /**
   * Whether the user has the thread: "user-has-it" (a takeover entry: stepped in or taken over), "wait" (a new user
   * message still being classified, or takeover.json unreadable: not known yet), or null.
   */
  function userState(threadId) {
    if (!ctx.takeoverOn) return null;
    if (ctx.stepIn.checking(threadId)) return "wait";
    try {
      if (HELD_STATES.has(deps.readTakeovers?.()?.threads?.[threadId]?.state)) return "user-has-it";
    } catch {
      return "wait";
    }
    // A user message newer than the last one classified: classified on this pass or the next.
    return ctx.stepIn.heldByUser(threadId) ? "wait" : null;
  }

  /** Why a marked, settled thread is left settled ("wait": not yet known); null when it is to be unsettled. */
  function skipReason(threadId, live) {
    if (live.archivedAt != null) return "archived";
    if (ctx.isSnoozed(threadId)) return "snoozed";
    return userState(threadId);
  }

  function giveUp(a, bot, threadId) {
    a.gaveUp = true;
    log("keep-open-gave-up", { bot, threadId, tries: a.tries });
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
    if (a.busy) return true;
    const why = skipReason(threadId, live);
    if (why === "wait") return true;
    if (why) {
      if (!a.skipped) log("keep-open-skipped", { bot, threadId, reason: why });
      a.skipped = true;
      return false;
    }
    if (nowMs() < a.nextMs) return true;
    // Every try has been made (the last one went through, yet the thread still shows this settle): left settled.
    if (a.tries >= KEEP_OPEN_MAX_TRIES) {
      giveUp(a, bot, threadId);
      return false;
    }
    // Another watcher owns the files: it does this (retire.js keeps the thread where it is meanwhile).
    if (!ctx.canSend()) return true;
    // The bot settled it meanwhile (its `settle` took the mark off): left settled.
    if (!markedNow(threadId, true)) return false;
    a.busy = true;
    a.tries += 1;
    log("keep-open-unsettle", { bot, threadId, try: a.tries });
    Promise.resolve()
      .then(() => deps.reopenThread(threadId))
      .then(
        async () => {
          // A `settle` of the bot's that landed while the unsettle was on its way: settled again, as the bot asked.
          if (!markedNow(threadId, true) && typeof deps.settleThread === "function") {
            try {
              await deps.settleThread(threadId);
              log("keep-open-resettled", { bot, threadId });
            } catch (e) {
              log("keep-open-resettle-failed", { bot, threadId, error: redactSecrets(e?.message ?? String(e)) });
            }
            a.busy = false;
            a.gaveUp = true;
            return;
          }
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
            giveUp(a, bot, threadId);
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
