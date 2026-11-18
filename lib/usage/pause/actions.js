import { isBusy } from "../../wake/statuses.js";
import { ordinalOf as defaultRunOrdinal } from "../../watcher/core/runs.js";
import { lowUsage, MAX_PAUSE_DISPATCHES, PAUSE_MESSAGE, RESUME_MESSAGE } from "./policy.js";
import { HELD_BACK, RETRY_MS } from "./schedulers.js";
import { isSnoozeHold } from "../../thread-snooze.js";

/**
 * What the low-usage pause sends: the usage look that starts a pause and its ask, the compaction and
 * the resume. Each step sends with fixed ids (`deps.messageIds()`, kept in the pause before it goes out),
 * so a retry is applied once. The backend says how a message reaches a running turn (`deps.deliveryFor`)
 * and sends it (`deps.sendMessage`). The ask only ever goes into the running turn: a run that ends without
 * having taken it ended on its own, and its own wake goes out (see the controller).
 * `ctx` (from lib/usage/pause/controller.js): deps, state, persist, log, nowMs, isoNow, liveById,
 * scheduler, lastCheck, dryLogged, mayDispatch, stillWanted, drop, handBack.
 */
export function createPauseActions(ctx) {
  const { deps, state, persist, log, nowMs, isoNow, liveById, lastCheck, dryLogged, mayDispatch, stillWanted, drop, handBack } = ctx;
  const { inFlight, scheduleAt } = ctx.scheduler;
  const runOrdinal = deps.runOrdinal ?? defaultRunOrdinal;

  /**
   * A message to the thread, with fixed ids (a retry is applied once by the backend). `delivery`: from
   * deps.deliveryFor, for a running turn; left out, the message starts a turn at once. `refuse(projection)`: a
   * reason not to send after all, read off the thread right before the send; the pause is then handed back
   * (the controller's handBack).
   * @returns {Promise<false | object | true>} false when nothing was sent (the pause was dropped or handed back, or
   *   the user took over meanwhile); else what the backend's send returned (true for nothing)
   */
  async function dispatchMessage(p, threadId, { text, commandId, messageId, delivery }, refuse) {
    if (!stillWanted(threadId, p)) return false;
    // Snoozed by now, though the watcher's snapshot may not show it yet: read the thread itself (a message would end
    // the snooze). The next pass ends the pause.
    if (deps.fetchProjection) {
      const projection = await Promise.resolve(deps.fetchProjection(threadId)).catch(() => null);
      if (isSnoozeHold(projection?.thread, nowMs()) || !stillWanted(threadId, p)) return false;
      const reason = refuse?.(projection);
      if (reason) {
        handBack(threadId, p, reason);
        return false;
      }
    }
    // Before dispatch: the watcher must never see the message without knowing who sent it.
    deps.recordSent(p.bot, threadId, messageId);
    return (await deps.sendMessage(threadId, { text, commandId, messageId, ...(delivery ? { delivery } : {}) })) ?? true;
  }

  /**
   * Why the paused run's thread is no longer the pause's to compact, from its projection: a run after the paused
   * one (the compaction's own excepted). `"ask-own-turn"` when that run is the ask itself: it reached T3 after the
   * run it was steered into had ended, and T3 starts such a message as a turn of its own, so the paused run ended
   * on its own; `"moved-on"` for anything else (a follow-up). null when there is none.
   */
  function wentOn(projection, p) {
    const after = runOrdinal(p.endedRunId);
    const later = (projection?.runs ?? []).filter(
      (r) => r?.id && r.id !== p.endedRunId && r.userMessageId !== p.compactMessageId && runOrdinal(r.id) > after,
    );
    if (!later.length) return null;
    return later.some((r) => r.userMessageId === p.messageId) ? "ask-own-turn" : "moved-on";
  }

  function checkUsage(t, live, threshold) {
    const { bot, threadId } = t;
    lastCheck.set(threadId, nowMs());
    inFlight(threadId, async () => {
      const usage = await deps.usageFor(threadId);
      const low = lowUsage(usage, threshold);
      if (!low) return;
      const cur = liveById.get(threadId);
      // Still running the same run, nothing pending, and not paused meanwhile.
      if (!cur || !isBusy(cur) || cur.pendingRuntimeRequest?.id || state.pauses[threadId] || cur.latestRunId !== live.latestRunId) return;
      if (!mayDispatch()) {
        if (deps.dryRun && dryLogged.get(threadId) !== cur.latestRunId) {
          dryLogged.set(threadId, cur.latestRunId);
          log("pause-dry-run", { bot, threadId, percentLeft: low.percentLeft, pauseAt: threshold, resetAt: low.resetAt });
        }
        return;
      }
      const p = {
        bot,
        phase: "asked",
        runId: cur.latestRunId,
        pauseAt: threshold,
        instanceId: usage?.self?.instanceId ?? null,
        percentLeft: low.percentLeft,
        resetAt: low.resetAt,
        windows: low.windows,
        askedAt: isoNow(),
        ...deps.messageIds(),
        attempts: 0,
      };
      state.pauses[threadId] = p;
      state.pauseAsked[threadId] = cur.latestRunId;
      persist();
      log("pause-low-usage", { bot, threadId, runId: p.runId, percentLeft: p.percentLeft, pauseAt: threshold, resetAt: p.resetAt });
      return ask(threadId, p);
    });
  }

  /**
   * Send the pause message into the running turn (see the backend's deliveryFor). Only ever steered in: a queued
   * message starts only once the turn has ended, so it would reach a thread that already finished. A thread whose
   * turn has ended, or whose provider can't take a message into the running turn without interrupting it, isn't
   * asked and the pause ends: that turn's end is its own, and wakes the bot as usual.
   */
  async function ask(threadId, p) {
    if (!stillWanted(threadId, p)) return HELD_BACK;
    p.attempts = (p.attempts ?? 0) + 1;
    try {
      const { delivery, mode } = await deps.deliveryFor(await deps.fetchProjection(threadId));
      if (mode === "held") {
        // A question or approval appeared: a message now would answer it. Asked once it is resolved.
        p.attempts--;
        return HELD_BACK;
      }
      if (mode !== "steer") {
        // `idle`: the turn ended before the message went out. Anything else: it can't go into the running turn.
        drop(threadId, p, mode === "idle" ? "turn-ended" : "cannot-steer");
        return;
      }
      const sent = await dispatchMessage(p, threadId, { text: PAUSE_MESSAGE, commandId: p.commandId, messageId: p.messageId, delivery });
      if (!sent) {
        p.attempts--;
        return HELD_BACK;
      }
      if (sent.turnEnded) {
        // The backend found the turn over as it sent, and sent nothing.
        drop(threadId, p, "turn-ended");
        return;
      }
      p.asked = mode;
      log("pause-asked", { bot: p.bot, threadId, runId: p.runId, delivery: mode });
      delete p.retryAt;
    } catch (e) {
      log("pause-ask-failed", { bot: p.bot, threadId, attempts: p.attempts, error: e?.message ?? String(e) });
      // Never asked: the turn's end is its own.
      if (p.attempts >= MAX_PAUSE_DISPATCHES) drop(threadId, p, "ask-failed");
      else {
        p.retryAt = new Date(nowMs() + RETRY_MS).toISOString();
        scheduleAt(threadId, nowMs() + RETRY_MS);
      }
    }
    if (state.pauses[threadId] === p) persist();
  }

  async function compact(threadId, p) {
    if (!p.compactCommandId || !p.compactMessageId) {
      const ids = deps.messageIds();
      p.compactCommandId ??= ids.commandId;
      p.compactMessageId ??= ids.messageId;
    }
    // Kept before it goes out: after a restart the same ids are sent again, which the backend applies once.
    persist();
    try {
      const sent = await dispatchMessage(
        p,
        threadId,
        { text: "/compact", commandId: p.compactCommandId, messageId: p.compactMessageId },
        // The thread went on after the paused run: never compacted, and that run's end is its own.
        (projection) => wentOn(projection, p),
      );
      // Not sent: tried again shortly (a user message still being classified, say), unless the pause is over.
      if (!sent) return state.pauses[threadId] === p ? HELD_BACK : undefined;
      p.compactRequestedAt = isoNow();
      log("pause-compacting", { bot: p.bot, threadId, runId: p.endedRunId });
    } catch (e) {
      // e.g. "This provider does not support context compaction.": the pause goes on without it.
      p.compactRequestedAt = isoNow();
      p.compactError = String(e?.message ?? e).slice(0, 200);
      log("pause-compact-failed", { bot: p.bot, threadId, error: e?.message ?? String(e) });
    }
    if (state.pauses[threadId] === p) persist();
  }

  /** Nothing happened in the thread since the pause (checked again after anything awaited). */
  function stillPaused(threadId, p) {
    const live = liveById.get(threadId);
    return Boolean(live) && !isBusy(live) && live.latestRunId === p.lastRunId && !live.pendingRuntimeRequest?.id;
  }

  async function resume(threadId, p) {
    if (!mayDispatch() || !stillPaused(threadId, p)) return HELD_BACK;
    p.resumeAttempts = (p.resumeAttempts ?? 0) + 1;
    if (!p.resumeCommandId || !p.resumeMessageId) {
      const ids = deps.messageIds();
      p.resumeCommandId ??= ids.commandId;
      p.resumeMessageId ??= ids.messageId;
    }
    persist();
    try {
      const sent = await dispatchMessage(p, threadId, {
        text: RESUME_MESSAGE,
        commandId: p.resumeCommandId,
        messageId: p.resumeMessageId,
      });
      if (!sent) return HELD_BACK;
      if (state.pauses[threadId] === p) delete state.pauses[threadId];
      persist();
      log("pause-resumed", { bot: p.bot, threadId, resetAt: p.resetAt });
    } catch (e) {
      log("pause-resume-failed", { bot: p.bot, threadId, attempts: p.resumeAttempts, error: e?.message ?? String(e) });
      if (p.resumeAttempts >= MAX_PAUSE_DISPATCHES) drop(threadId, p, "resume-failed");
      else scheduleAt(threadId, nowMs() + RETRY_MS);
    }
  }

  return { checkUsage, ask, compact, resume };
}
