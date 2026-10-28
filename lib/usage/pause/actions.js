import { newCommandId, newMessageId } from "../../backend/t3/ws-rpc.js";
import { pauseDispatchMode } from "./dispatch-mode.js";
import { isBusy } from "../../wake/statuses.js";
import { lowUsage, MAX_PAUSE_DISPATCHES, PAUSE_MESSAGE, RESUME_MESSAGE } from "./policy.js";
import { HELD_BACK, RETRY_MS } from "./schedulers.js";

/**
 * What the low-usage pause sends: the usage look that starts a pause and its ask, the compaction and
 * the resume. Each step sends with fixed command and message ids, so a retry is applied once.
 * `ctx` (from lib/usage/pause/controller.js): deps, state, persist, log, nowMs, isoNow, liveById,
 * scheduler, lastCheck, dryLogged, mayDispatch, stillWanted, drop.
 */
export function createPauseActions(ctx) {
  const { deps, state, persist, log, nowMs, isoNow, liveById, lastCheck, dryLogged, mayDispatch, stillWanted, drop } = ctx;
  const { inFlight, scheduleAt } = ctx.scheduler;

  /**
   * A message to the thread, with a fixed command and message id (a retry is applied once by T3).
   * @returns {Promise<boolean>} false when nothing was sent (the pause was dropped or the user took over meanwhile)
   */
  async function dispatchMessage(p, threadId, { text, commandId, messageId, mode }) {
    if (!stillWanted(threadId, p)) return false;
    const command = {
      type: "message.dispatch",
      commandId,
      createdBy: "user",
      creationSource: "mcp",
      threadId,
      messageId,
      text,
      attachments: [],
      dispatchMode: mode,
    };
    // Before dispatch: the watcher must never see the message without knowing who sent it.
    deps.recordSent(p.bot, threadId, messageId);
    await deps.dispatchCommand(command);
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
        commandId: newCommandId(),
        messageId: newMessageId(),
        attempts: 0,
      };
      state.pauses[threadId] = p;
      state.pauseAsked[threadId] = cur.latestRunId;
      persist();
      log("pause-low-usage", { bot, threadId, runId: p.runId, percentLeft: p.percentLeft, pauseAt: threshold, resetAt: p.resetAt });
      return ask(threadId, p);
    });
  }

  /** Send the pause message to the running turn (see pauseDispatchMode). An idle thread needs none. */
  async function ask(threadId, p) {
    if (!stillWanted(threadId, p)) return HELD_BACK;
    p.attempts = (p.attempts ?? 0) + 1;
    try {
      const projection = await deps.fetchProjection(threadId);
      const { dispatchMode, mode } = pauseDispatchMode(projection);
      if ((projection?.runtimeRequests ?? []).some((r) => r?.status === "pending")) {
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
        if (!(await dispatchMessage(p, threadId, { text: PAUSE_MESSAGE, commandId: p.commandId, messageId: p.messageId, mode: dispatchMode }))) {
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
    p.compactCommandId ??= newCommandId();
    p.compactMessageId ??= newMessageId();
    // Kept before it goes out: after a restart the same ids are sent again, which T3 applies once.
    persist();
    try {
      const sent = await dispatchMessage(p, threadId, {
        text: "/compact",
        commandId: p.compactCommandId,
        messageId: p.compactMessageId,
        mode: { type: "start_immediately" },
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
    p.resumeCommandId ??= newCommandId();
    p.resumeMessageId ??= newMessageId();
    persist();
    try {
      const sent = await dispatchMessage(p, threadId, {
        text: RESUME_MESSAGE,
        commandId: p.resumeCommandId,
        messageId: p.resumeMessageId,
        mode: { type: "start_immediately" },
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
