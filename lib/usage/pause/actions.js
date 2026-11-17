import { isBusy } from "../../wake/statuses.js";
import { lowUsage, MAX_PAUSE_DISPATCHES, PAUSE_MESSAGE, RESUME_MESSAGE } from "./policy.js";
import { HELD_BACK, RETRY_MS } from "./schedulers.js";
import { isSnoozeHold } from "../../thread-snooze.js";

/**
 * What the low-usage pause sends: the usage look that starts a pause and its ask, the compaction and
 * the resume. Each step sends with fixed ids (`deps.messageIds()`, kept in the pause before it goes out),
 * so a retry is applied once. The backend says how a message reaches a running turn (`deps.deliveryFor`)
 * and sends it (`deps.sendMessage`).
 * `ctx` (from lib/usage/pause/controller.js): deps, state, persist, log, nowMs, isoNow, liveById,
 * scheduler, lastCheck, dryLogged, mayDispatch, stillWanted, drop.
 */
export function createPauseActions(ctx) {
  const { deps, state, persist, log, nowMs, isoNow, liveById, lastCheck, dryLogged, mayDispatch, stillWanted, drop } = ctx;
  const { inFlight, scheduleAt } = ctx.scheduler;

  /**
   * A message to the thread, with fixed ids (a retry is applied once by the backend). `delivery`: from
   * deps.deliveryFor, for a running turn; left out, the message starts a turn at once.
   * @returns {Promise<boolean>} false when nothing was sent (the pause was dropped or the user took over meanwhile)
   */
  async function dispatchMessage(p, threadId, { text, commandId, messageId, delivery }) {
    if (!stillWanted(threadId, p)) return false;
    // Snoozed by now, though the watcher's snapshot may not show it yet: read the thread itself (a message would end
    // the snooze). The next pass ends the pause.
    if (deps.fetchProjection) {
      const projection = await Promise.resolve(deps.fetchProjection(threadId)).catch(() => null);
      if (isSnoozeHold(projection?.thread, nowMs()) || !stillWanted(threadId, p)) return false;
    }
    // Before dispatch: the watcher must never see the message without knowing who sent it.
    deps.recordSent(p.bot, threadId, messageId);
    await deps.sendMessage(threadId, { text, commandId, messageId, ...(delivery ? { delivery } : {}) });
    return true;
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

  /** Send the pause message to the running turn (see the backend's deliveryFor). An idle thread needs none. */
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
      if (mode === "idle") {
        // The turn ended before the message went out: nothing to ask.
        p.asked = "turn-ended";
      } else if (mode === "none") {
        // The provider can neither steer without interrupting nor queue: wait for the turn to end.
        p.asked = "cannot-deliver";
        log("pause-not-asked", { bot: p.bot, threadId, runId: p.runId, reason: "provider can't take it without an interrupt" });
      } else {
        if (!(await dispatchMessage(p, threadId, { text: PAUSE_MESSAGE, commandId: p.commandId, messageId: p.messageId, delivery }))) {
          p.attempts--;
          return HELD_BACK;
        }
        p.asked = mode;
        log("pause-asked", { bot: p.bot, threadId, runId: p.runId, delivery: mode });
      }
      delete p.retryAt;
    } catch (e) {
      log("pause-ask-failed", { bot: p.bot, threadId, attempts: p.attempts, error: e?.message ?? String(e) });
      if (p.attempts >= MAX_PAUSE_DISPATCHES) p.asked = "failed";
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
      const sent = await dispatchMessage(p, threadId, {
        text: "/compact",
        commandId: p.compactCommandId,
        messageId: p.compactMessageId,
      });
      // Not sent (a user message still being classified, say): tried again shortly.
      if (!sent) return HELD_BACK;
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
