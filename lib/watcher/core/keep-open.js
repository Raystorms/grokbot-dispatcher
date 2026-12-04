import { isShellThreadSettled } from "../../shell-thread.js";
import { redactedError } from "../../redact.js";
import { KEEP_OPEN_MAX_REOPENS, KEEP_OPEN_MAX_TRIES, KEEP_OPEN_RETRY_MS, KEEP_OPEN_WINDOW_MS } from "./constants.js";

/**
 * The keep-open mark (lib/sessions/thread-actions.js keepOpenThread, the thread store's `keepOpen`): a marked thread
 * its backend settled without being asked (T3 settles a thread when its pull request merges; the bot's own `settle`
 * takes the mark off first) is unsettled again, so it keeps auto-compacting and sending wakes. Only once nothing is
 * left to do for that settle: retire.js asks here (`hold`) where it would move the thread to the Settled section, so
 * the settle's final wake (finals.js) has gone out, or been decided, exactly as for any other thread, before the
 * thread is reopened. The thread then stays active (never in the Settled section), and the bot is not woken for it.
 *
 * The mark is read again from the store right before the unsettle and right after it (`deps.isKeptOpen`): a `settle`
 * of the bot's that took it off first wins, and one that landed while the unsettle was on its way is made again
 * (`deps.settleThread`, up to KEEP_OPEN_MAX_TRIES times, KEEP_OPEN_RETRY_MS apart; log: `keep-open-resettled`, or
 * `keep-open-resettle-failed`).
 *
 * Left settled (moved to the Settled section as usual, the mark kept for a later reopen): a thread settled before it
 * was marked (`keepOpenAt`), one archived in its backend, one snoozed (lib/thread-snooze.js isSnoozeHold), one the user has taken over or stepped in on (step-in.js
 * userHold), one whose settle KEEP_OPEN_MAX_TRIES unsettles didn't undo (failed, or the thread still showing that settle
 * after them; tried every KEEP_OPEN_RETRY_MS), one already unsettled KEEP_OPEN_MAX_REOPENS times in the last
 * KEEP_OPEN_WINDOW_MS (something keeps settling it), one brought back from the Settled section only for a final wake
 * (`leaveSettled`), and every thread of a watcher that changes no session (a dry run, or one with a folder of its own:
 * no `deps.reopenThread`), and one with a user message that came with the settle (never classified: it may be the
 * user's). While it isn't known yet whether the user has it (a user message being classified), it waits (stays
 * active, settled).
 * Logs: `keep-open-unsettle` (asked), `keep-open-unsettled`, `keep-open-failed`, `keep-open-gave-up`, and
 * `keep-open-skipped` (with `reason`) once per settle.
 * @param {object} ctx the core's shared context
 */
export function createKeepOpen(ctx) {
  const { deps, log, liveById, nowMs } = ctx;
  /** threadId -> { settle, tries, nextMs, busy, gaveUp, skipped }: the backend's settle being undone */
  const attempts = new Map();
  /** threadId -> when (ms) it was unsettled here, within the last KEEP_OPEN_WINDOW_MS */
  const reopened = new Map();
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
  /** The settle the thread shows (a later settle, after a reopen, is another one with its own tries). */
  const settleOf = (live) => String(live.settledAt ?? live.settledOverride ?? "");
  /** Its unsettles here within the window. */
  const recentReopens = (threadId) => (reopened.get(threadId) ?? []).filter((ms) => nowMs() - ms < KEEP_OPEN_WINDOW_MS);

  /** Why a marked, settled thread is left settled ("wait": not known yet); null when it is to be unsettled. */
  function skipReason(t, live) {
    const { threadId } = t;
    // Settled before it was marked: that settle was the thread being settled, not one to undo (`unsettle` reopens it).
    const markedAt = Date.parse(t.keepOpenAt ?? "");
    const settledAt = Date.parse(live.settledAt ?? "");
    if (Number.isFinite(markedAt) && Number.isFinite(settledAt) && settledAt < markedAt) return "settled-before-mark";
    if (live.archivedAt != null) return "archived";
    if (ctx.isSnoozed(threadId)) return "snoozed";
    const user = ctx.stepIn.userHold(threadId);
    if (user === "pending") return "wait";
    if (user === "held") return "user-has-it";
    // A user message that came with the settle: never classified once the thread is settled, so it may be the user's.
    if (user === "unseen") return "user-typed";
    if (recentReopens(threadId).length >= KEEP_OPEN_MAX_REOPENS) return "reopened-too-often";
    return null;
  }

  function giveUp(a, bot, threadId) {
    a.gaveUp = true;
    log("keep-open-gave-up", { bot, threadId, tries: a.tries });
  }

  function logResettle(bot, threadId, result, alreadyDone) {
    log(alreadyDone ? "keep-open-resettle-already-done" : "keep-open-resettled", {
      bot, threadId,
      ...(alreadyDone ? { reason: alreadyDone } : {}),
      ...(result?.deletedScheduledTasks?.length ? { deletedScheduledTasks: result.deletedScheduledTasks } : {}),
    });
    for (const warning of result?.warnings ?? []) log("keep-open-resettle-warning", { bot, threadId, error: redactedError(warning) });
  }

  /**
   * Settle it again (a bot's `settle` that landed while the unsettle was on its way): tried up to KEEP_OPEN_MAX_TRIES
   * times, KEEP_OPEN_RETRY_MS apart (`deps.later`), each time only while the mark is still off.
   */
  async function resettle(bot, threadId, tryNo = 1) {
    try {
      logResettle(bot, threadId, await deps.settleThread(threadId));
    } catch (e) {
      if (e?.code === "thread-gone" || e?.code === "thread-archived") {
        logResettle(bot, threadId, e.scheduleCleanup, e.code);
        return;
      }
      const error = redactedError(e);
      if (tryNo >= KEEP_OPEN_MAX_TRIES || typeof deps.later !== "function") {
        log("keep-open-resettle-failed", { bot, threadId, tries: tryNo, error });
        return;
      }
      log("keep-open-resettle-retry", { bot, threadId, try: tryNo, error });
      deps.later(KEEP_OPEN_RETRY_MS, () => {
        if (!markedNow(threadId, false)) resettle(bot, threadId, tryNo + 1);
      });
    }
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
    const settle = settleOf(live);
    let a = attempts.get(threadId);
    if (!a || a.settle !== settle) {
      a = { settle, tries: 0, nextMs: 0, busy: false, gaveUp: false, skipped: false };
      attempts.set(threadId, a);
    }
    if (a.gaveUp) return false;
    if (a.busy || nowMs() < a.nextMs) return true;
    const why = skipReason(t, live);
    if (why === "wait") return true;
    if (why) {
      if (!a.skipped) log("keep-open-skipped", { bot, threadId, reason: why });
      a.skipped = true;
      return false;
    }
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
          reopened.set(threadId, [...recentReopens(threadId), nowMs()]);
          // A `settle` of the bot's that landed while the unsettle was on its way: settled again, as the bot asked.
          if (!markedNow(threadId, true) && typeof deps.settleThread === "function") {
            await resettle(bot, threadId);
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
          log("keep-open-failed", { bot, threadId, try: a.tries, error: redactedError(e) });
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

  /**
   * retire.js, for a thread brought back from the Settled section only for its final wake: its settle stands (it was
   * left settled once), so it goes back once that wake is decided.
   */
  function leaveSettled(threadId, live) {
    attempts.set(threadId, { settle: settleOf(live), tries: 0, nextMs: 0, busy: false, gaveUp: true, skipped: true });
  }

  /**
   * Drop what is kept for threads that are gone (see pruneThreadCaches); an attempt also once the thread shows
   * unsettled, and unsettle times once out of the window.
   */
  function prune(gone) {
    for (const [id, a] of [...attempts]) {
      const live = liveById.get(id);
      if (gone(id) || (!a.busy && !(live && isShellThreadSettled(live)))) attempts.delete(id);
    }
    for (const id of [...reopened.keys()]) {
      const recent = recentReopens(id);
      if (gone(id) || !recent.length) reopened.delete(id);
      else reopened.set(id, recent);
    }
    for (const id of [...timers.keys()]) if (!attempts.has(id)) timers.delete(id);
  }

  return { hold, leaveSettled, prune };
}
