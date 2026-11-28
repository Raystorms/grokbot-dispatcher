import { isBusy } from "../../../wake/statuses.js";
import { ordinalOf as defaultRunOrdinal } from "../runs.js";
import { ARMED, lowUsage, MAX_PAUSE_DISPATCHES, PAUSE_MESSAGE, PAUSE_WINDOW_NAMES, RESUME_EARLY_MESSAGE, RESUME_MESSAGE, RESUME_OFF_MESSAGE, usageRecovered } from "../../../usage/pause/policy.js";

/** What the resume says, by why it resumes (see resume). */
const RESUME_TEXTS = { reset: RESUME_MESSAGE, recovered: RESUME_EARLY_MESSAGE, off: RESUME_OFF_MESSAGE };
import { HELD_BACK, RETRY_MS } from "./schedulers.js";
import { isSnoozeHold } from "../../../thread-snooze.js";
import { askedRunGoing } from "./phase.js";
import { findOwnStartRun, projectionAllowsStart, reconcileStartTurn } from "./start-turn.js";


/**
 * What the low-usage pause sends: the usage look that starts a pause and its ask, the compaction and
 * the resume. Each step sends with fixed ids (`deps.messageIds()`, kept in the pause before it goes out),
 * so a retry is applied once. The backend says how a message reaches a running turn (`deps.deliveryFor`)
 * and sends it (`deps.sendMessage`). The ask only ever goes into the running turn: a run that ends without
 * having taken it ended on its own, and its own wake goes out (see the controller).
 * `ctx` (from lib/watcher/core/pause/controller.js): deps, state, persist, log, nowMs, isoNow, liveById,
 * scheduler, lastCheck, dryLogged, mayDispatch, stillWanted, drop, handBack, markAsked, notSteerable (threadId -> run
 * that can't take the ask), askIds (threadId -> message id of the last ask sent into it).
 */
export function createPauseActions(ctx) {
  const { deps, state, persist, log, nowMs, isoNow, liveById, lastCheck, dryLogged, mayDispatch, stillWanted, drop, handBack, markAsked, notSteerable, askIds } = ctx;
  const { inFlight, scheduleAt } = ctx.scheduler;
  const runOrdinal = deps.runOrdinal ?? defaultRunOrdinal;

  /**
   * A message to the thread, with fixed ids (a retry is applied once by the backend). `delivery`: from
   * deps.deliveryFor, for a running turn; left out, the message starts a turn at once. `refuse(projection)`: why not
   * to send after all (`{ reason, runId? }`), read off the thread right before the send; the pause is then handed back
   * (the controller's handBack). `projection`: the thread as just read, checked instead of reading it again.
   * @returns {Promise<false | object | true>} false when nothing was sent (the pause was dropped or handed back, or
   *   the user took over meanwhile); else what the backend's send returned (true for nothing)
   */
  async function dispatchMessage(p, threadId, { text, commandId, messageId, delivery }, { refuse, projection } = {}) {
    if (!stillWanted(threadId, p)) return false;
    // Snoozed by now, though the watcher's snapshot may not show it yet: read the thread itself (a message would end
    // the snooze). The next pass ends the pause.
    if (deps.fetchProjection) {
      const read = projection ?? (await Promise.resolve(deps.fetchProjection(threadId)).catch(() => null));
      if (isSnoozeHold(read?.thread, nowMs()) || !stillWanted(threadId, p)) return false;
      const refused = refuse?.(read);
      if (refused) {
        handBack(threadId, p, refused.reason);
        return false;
      }
    }
    // Before dispatch: the watcher must never see the message without knowing who sent it.
    deps.recordSent(p.bot, threadId, messageId);
    return (await deps.sendMessage(threadId, { text, commandId, messageId, ...(delivery ? { delivery } : {}) })) ?? true;
  }

  /**
   * Why the paused run's thread is no longer the pause's to compact: a run after the paused one (the compaction's own
   * excepted), in the projection or, when that couldn't be read, in the watcher's snapshot. `"ask-own-turn"` when it
   * is the ask itself: it reached T3 after the run it was steered into had ended, and T3 starts such a message as a
   * turn of its own, so the paused run ended on its own; `"moved-on"` for anything else (a follow-up). `runId`: the
   * run after the paused one. null when there is none.
   * @returns {{ reason: string, runId: string } | null}
   */
  function wentOn(threadId, projection, p) {
    const after = runOrdinal(p.endedRunId);
    const later = (projection?.runs ?? [])
      .filter((r) => r?.id && r.id !== p.endedRunId && r.userMessageId !== p.compactMessageId && runOrdinal(r.id) > after)
      .sort((a, b) => runOrdinal(a.id) - runOrdinal(b.id));
    const own = later.find((r) => r.userMessageId === p.messageId);
    if (own) return { reason: "ask-own-turn", runId: own.id };
    if (later.length) return { reason: "moved-on", runId: later[0].id };
    if (projection) return null;
    const latest = liveById.get(threadId)?.latestRunId;
    return latest && latest !== p.endedRunId ? { reason: "moved-on", runId: latest } : null;
  }

  /** `runId` is the turn an earlier pause's ask started by itself (askIds: the last ask sent into the thread). */
  function isOwnAsk(threadId, projection, runId) {
    const askId = askIds.get(threadId);
    return Boolean(askId) && (projection?.runs ?? []).some((r) => r?.id === runId && r.userMessageId === askId);
  }

  /**
   * Usage is under a threshold but there is no running turn to ask: it ended, or its wake is held for pending work (a
   * subagent still going), or a follow-up waits behind the running one. A pause is recorded all the same, `armed`: `read`
   * shows it, and the next run that starts is asked at once (the controller), so it does not run on unasked. Nothing is
   * sent, compacted or resumed for it; it ends when that run is asked (the pause then goes on as any), when usage is back
   * above the thresholds, or when no threshold that tripped it is on any more.
   */
  function arm(threadId, cur, { bot, thresholds, instanceId, model, low, why, reason }) {
    const fields = {
      pauseAt: low.windows[0].pauseAt,
      pauseWindow: low.windows[0].scope,
      thresholds: { session: thresholds.session ?? null, weekly: thresholds.weekly ?? null },
      instanceId,
      model,
      percentLeft: low.percentLeft,
      resetAt: low.resetAt,
      windows: low.windows,
    };
    const was = state.pauses[threadId];
    if (was?.phase === ARMED) {
      // Already armed: what `read` shows follows the usage as it is now.
      if (Object.keys(fields).some((k) => JSON.stringify(was[k]) !== JSON.stringify(fields[k]))) {
        Object.assign(was, fields);
        persist();
      }
      return;
    }
    state.pauses[threadId] = { bot, phase: ARMED, ...fields, armedAt: isoNow() };
    persist();
    log("pause-armed", { bot, threadId, runId: cur.latestRunId, ...why, resetAt: low.resetAt, reason });
  }

  /** `thresholds`: the thread's `{ session, weekly }` (policy.js resolvePauseThresholds). */
  function checkUsage(t, live, thresholds, pickConfig = null) {
    const { bot, threadId } = t;
    lastCheck.set(threadId, nowMs());
    inFlight(threadId, async () => {
      const usage = await deps.usageFor(threadId);
      const curLive = liveById.get(threadId) ?? live;
      const instanceId = curLive?.providerInstanceId ?? curLive?.modelSelection?.instanceId ?? t.instanceId ?? usage?.self?.instanceId ?? null;
      const model = curLive?.modelSelection?.model ?? t.model ?? null;
      const opts = { instanceId, model, config: pickConfig };
      const low = lowUsage(usage, thresholds, opts);
      if (!low) {
        // An armed pause (see arm) whose usage is back above every threshold by itself: nothing left to ask for.
        const armed = state.pauses[threadId];
        if (armed?.phase === ARMED && usageRecovered(usage, thresholds, opts)) drop(threadId, armed, "recovered");
        return;
      }
      // The window that decides the resume (the latest reset), and the threshold it went under.
      const tripped = low.windows[0];
      const why = { percentLeft: low.percentLeft, pauseAt: tripped.pauseAt, pauseWindow: PAUSE_WINDOW_NAMES[tripped.scope], windowId: tripped.id };
      const cur = liveById.get(threadId);
      // Still running the same run, nothing pending, and not paused meanwhile (an armed pause is no pause yet). Not
      // while a follow-up is queued behind the running turn (T3 shows it as the latest run): the ask would go into the
      // running one, the follow-up would then run unasked. That case is armed (below), so the follow-up is asked once it
      // runs.
      const noPause = () => !state.pauses[threadId] || state.pauses[threadId].phase === ARMED;
      const same = (now) =>
        Boolean(now) && isBusy(now) && !now.pendingRuntimeRequest?.id && noPause() && now.latestRunId === live.latestRunId && (now.activeRunId ?? now.latestRunId) === now.latestRunId;
      const sameIdleBg = (now) =>
        Boolean(now) && !isBusy(now) && now.status === "completed" && !now.pendingRuntimeRequest?.id && noPause() && now.latestRunId === live.latestRunId && Boolean(deps.hasBackgroundWork?.(now));
      // The turn ended meanwhile, or is held for a passive watch, or a follow-up waits behind the running one: a pause
      // is still recorded (usage is under a threshold now, whatever the turn), so the next run is asked as it starts.
      const armHere = (now, { idle = false } = {}) => {
        if (!mayDispatch()) {
          // Logged once per run, as for a running turn.
          const key = `armed:${now?.latestRunId}`;
          if (deps.dryRun && now && dryLogged.get(threadId) !== key) {
            dryLogged.set(threadId, key);
            log("pause-dry-run", { bot, threadId, ...why, resetAt: low.resetAt, armed: true });
          }
          return;
        }
        if (noPause() && now && !now.pendingRuntimeRequest?.id && (idle || (!isBusy(now) && now.status === "completed") || (now.latestRunId === live.latestRunId && (now.activeRunId ?? now.latestRunId) !== now.latestRunId))) {
          arm(threadId, now, { bot, thresholds, instanceId, model, low, why, reason: idle ? "idle" : isBusy(now) ? "run-queued" : deps.heldForWork?.(now) ? "held-for-work" : "turn-ended" });
        }
      };
      const startTurn = !same(cur) && sameIdleBg(cur);
      if (!same(cur) && !startTurn) return armHere(cur);
      if (!mayDispatch()) {
        if (deps.dryRun && dryLogged.get(threadId) !== cur.latestRunId) {
          dryLogged.set(threadId, cur.latestRunId);
          log("pause-dry-run", { bot, threadId, ...why, resetAt: low.resetAt });
        }
        return;
      }
      // How the ask would reach the turn, before any pause is kept for it. Not now (`held`, or `idle` while the
      // snapshot still shows the run going, or the thread unreadable): looked at again on the next check.
      const projection = await Promise.resolve(deps.fetchProjection(threadId)).catch(() => null);
      if (!projection) return;
      // The run is an earlier pause's own ask, started as a turn of its own (it reached the thread after the run it was
      // steered into had ended): never asked a second time.
      if (isOwnAsk(threadId, projection, cur.latestRunId)) {
        markAsked(threadId, cur.latestRunId);
        return;
      }
      const first = { projection, ...(await deps.deliveryFor(projection)) };
      const after = liveById.get(threadId);
      if (startTurn ? !sameIdleBg(after) : !same(after)) return armHere(after);
      // `held`: a question or approval waits, or the turn can't be judged yet.
      if (first.mode === "held") return;
      if (startTurn) {
        // An idle thread with background work starts a new turn; validate against the fresher projection first.
        if (first.mode !== "idle") return;
        if (!projectionAllowsStart(projection, after, cur.latestRunId, { runOrdinal, hasBackgroundWork: deps.hasBackgroundWork }).ok) return;
      } else {
        // `idle`: no turn runs in the thread though the snapshot still shows the run going: over, as far as asking goes.
        if (first.mode === "idle") return armHere(after, { idle: true });
        if (first.mode !== "steer") {
          // The provider can't take a message into the running turn without interrupting it (a queued one would start
          // only after the turn has ended): this run is never asked, and its end wakes the bot as usual. Kept in memory
          // only (no state write per run): after a restart it is looked at, and logged, once more.
          notSteerable.set(threadId, cur.latestRunId);
          log("pause-not-asked", { bot, threadId, runId: cur.latestRunId, ...why, reason: "cannot-steer" });
          return;
        }
      }
      const p = {
        bot,
        phase: "asked",
        runId: cur.latestRunId,
        ...(startTurn ? { startTurn: true } : {}),
        // The threshold that tripped and its window; `thresholds`: both of the thread's, which the pause is judged by.
        pauseAt: tripped.pauseAt,
        pauseWindow: tripped.scope,
        thresholds: { session: thresholds.session ?? null, weekly: thresholds.weekly ?? null },
        instanceId,
        model,
        percentLeft: low.percentLeft,
        resetAt: low.resetAt,
        windows: low.windows,
        askedAt: isoNow(),
        ...deps.messageIds(),
        attempts: 0,
      };
      state.pauses[threadId] = p;
      markAsked(threadId, cur.latestRunId); // one write for both
      log("pause-low-usage", { bot, threadId, runId: p.runId, ...why, resetAt: p.resetAt, ...(startTurn ? { backgroundWork: true } : {}) });
      return ask(threadId, p, first);
    });
  }

  /**
   * Send the pause message into the running turn the pause is for (see the backend's deliveryFor). Only ever steered
   * in, and only while that run is the one going: a queued message starts only once the turn has ended, so it would
   * reach a thread that already finished, and a later run is another task. A run that has ended (or that the thread
   * went on from), or a provider that can't take a message into the running turn without interrupting it, isn't
   * asked and the pause ends: that turn's end is its own, and wakes the bot as usual. `first`: the delivery
   * checkUsage just read (`{ mode, delivery, projection }`); left out (a retry), read again.
   */
  async function ask(threadId, p, first) {
    if (!stillWanted(threadId, p)) return HELD_BACK;
    p.attempts = (p.attempts ?? 0) + 1;
    if (p.startTurn && state.pauses[threadId] === p) persist();
    try {
      const projection = first?.projection ?? (await deps.fetchProjection(threadId));
      const { delivery, mode } = first ?? (await deps.deliveryFor(projection));
      if (mode === "held") {
        // A question or approval appeared (a message now would answer it), or the turn can't be judged yet: later.
        p.attempts--;
        return HELD_BACK;
      }
      const cur = liveById.get(threadId);
      if (p.startTurn) {
        const own = findOwnStartRun(projection, p.messageId);
        if (own) {
          p.asked = "start";
          p.pauseRunId = own.id;
          delete p.retryAt;
          markAsked(threadId, own.id);
          return;
        }
        if (!cur || isBusy(cur) || cur.latestRunId !== p.runId) {
          drop(threadId, p, "moved-on");
          return;
        }
        if (cur.status !== "completed" || !deps.hasBackgroundWork?.(cur)) {
          drop(threadId, p, "ended-on-its-own");
          return;
        }
        if (mode !== "idle") {
          p.attempts--;
          return HELD_BACK;
        }
        const check = projectionAllowsStart(projection, cur, p.runId, { runOrdinal, hasBackgroundWork: deps.hasBackgroundWork });
        if (!check.ok) {
          drop(threadId, p, check.reason);
          return;
        }
      } else {
        if (!askedRunGoing(cur, p.runId)) {
          drop(threadId, p, cur?.latestRunId === p.runId ? "turn-ended" : "moved-on");
          return;
        }
        if (cur.latestRunId !== p.runId) {
          // A follow-up was queued behind the run before the ask went out: asking now would wrap up the running turn
          // while the follow-up runs unasked after it. The pause ends; the follow-up is looked at once it runs.
          drop(threadId, p, "follow-up-queued");
          return;
        }
        if (mode === "idle") {
          // No turn running in the thread while the snapshot still shows the run going: one of them lags. Looked at
          // again shortly; once the snapshot shows the end, the pause ends.
          p.attempts--;
          return HELD_BACK;
        }
        if (mode !== "steer") {
          drop(threadId, p, "cannot-steer");
          return;
        }
      }
      const sent = await dispatchMessage(
        p,
        threadId,
        { text: PAUSE_MESSAGE, commandId: p.commandId, messageId: p.messageId, ...(p.startTurn ? {} : { delivery }) },
        { projection },
      );
      if (!sent) {
        p.attempts--;
        return HELD_BACK;
      }
      if (sent.turnEnded) {
        // The backend found the turn over as it sent, and sent nothing: nothing of it stays in the sent log.
        deps.forgetSent?.(p.bot, threadId, p.messageId);
        drop(threadId, p, "turn-ended");
        return;
      }
      p.asked = p.startTurn ? "start" : mode;
      log("pause-asked", { bot: p.bot, threadId, runId: p.runId, delivery: p.asked });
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

  const reconcileStart = (threadId, p, opts) => reconcileStartTurn(ctx, threadId, p, opts);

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
        { refuse: (projection) => wentOn(threadId, projection, p) },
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

  /**
   * `reason`, said in the message: `reset` (the limit reset), `recovered` (usage back above the thresholds before the
   * reset: the controller's recovery look) or `off` (no threshold that held the pause is on any more). Kept on the pause,
   * so a retry sends the same text.
   */
  async function resume(threadId, p, { reason = "reset" } = {}) {
    if (!mayDispatch() || !stillPaused(threadId, p)) return HELD_BACK;
    // The first attempt decides the text, and every retry sends it again with the same ids (one the backend applies
    // once: an attempt that failed may still have landed). A retry at the reset after an early attempt failed still
    // says usage is back above the threshold, which is as true then.
    if (!p.resumeAttempts) p.resumeReason = RESUME_TEXTS[reason] ? reason : "reset";
    p.resumeAttempts = (p.resumeAttempts ?? 0) + 1;
    if (!p.resumeCommandId || !p.resumeMessageId) {
      const ids = deps.messageIds();
      p.resumeCommandId ??= ids.commandId;
      p.resumeMessageId ??= ids.messageId;
    }
    persist();
    try {
      const sent = await dispatchMessage(p, threadId, {
        text: RESUME_TEXTS[p.resumeReason] ?? RESUME_MESSAGE,
        commandId: p.resumeCommandId,
        messageId: p.resumeMessageId,
      });
      if (!sent) return HELD_BACK;
      if (state.pauses[threadId] === p) delete state.pauses[threadId];
      persist();
      log("pause-resumed", { bot: p.bot, threadId, resetAt: p.resetAt, reason: p.resumeReason ?? "reset" });
    } catch (e) {
      log("pause-resume-failed", { bot: p.bot, threadId, attempts: p.resumeAttempts, error: e?.message ?? String(e) });
      if (p.resumeAttempts >= MAX_PAUSE_DISPATCHES) drop(threadId, p, "resume-failed");
      else scheduleAt(threadId, nowMs() + RETRY_MS);
    }
  }

  return { checkUsage, ask, reconcileStart, compact, resume };
}
