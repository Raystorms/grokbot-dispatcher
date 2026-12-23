import { applyClaims, BOT_MAPS, botParts, idOfKey } from "./claims.js";
import { planNotifications } from "./planning.js";
import { GROUP_HELD, POOL_HELD } from "./groups.js";
import { CAP_HELD } from "./cap.js";
import { STALE_DROPPED, staleReason } from "./stale.js";
import { IDLE_UNSETTLED_STATUS, PAUSED_STATUS } from "../../wake/statuses.js";
import { runOfKey, statusOfKey } from "./runs.js";
import { defaultPoolSeconds } from "../../wake/policy.js";

/**
 * The marks the bots left on their threads, by thread. With each stop mark, whether the bot drops a stopped thread's
 * later wakes (dropAfterStop, stale.js), so every staleness check (held, folded, re-sent, settling) agrees; and when
 * the bot last reopened it (an undo, staleHolds).
 */
function botMarksOf(ctx, all) {
  return new Map(
    all
      .filter((t) => typeof t.botSettledAt === "string" || typeof t.botStoppedAt === "string" || typeof t.reopenedAt === "string")
      .map((t) => [
        t.threadId,
        {
          settledAt: t.botSettledAt,
          stoppedAt: t.botStoppedAt,
          ...(typeof t.reopenedAt === "string" ? { reopenedAt: t.reopenedAt } : {}),
          ...(typeof t.botStoppedAt === "string" && ctx.wakePolicyFor(t.bot)?.dropAfterStop === true ? { afterStop: true } : {}),
        },
      ]),
  );
}

/**
 * The evaluate pass, pruning helpers, and the after-flight queue handler.
 * Extracted from index.js and delivery.js; all coordination goes through `ctx`.
 * @param {object} ctx the core's shared context (fully initialised before this is called)
 * @param {object} opts
 * @param {boolean} opts.initialBaseline
 * @param {(config: object) => number} opts.stallMsFor
 * @param {(config: object) => number} opts.jobHoldMsFor
 * @param {(config: object) => number} opts.monitorHoldMsFor
 * @param {(config: object) => number} opts.worktreeStallMsFor
 * @param {(config: object) => number} opts.groupHoldMsFor
 * @returns {() => Promise<void>} the evaluate function
 */
export function createEvaluate(ctx, { initialBaseline, stallMsFor, jobHoldMsFor, monitorHoldMsFor, worktreeStallMsFor, groupHoldMsFor }) {
  const { state, log, liveById, inFlight, queued, stats, nowMs, isoNow, schedulePersist } = ctx;
  let baselinePending = Boolean(initialBaseline);

  /**
   * Per-thread collections must not outgrow the threads: dropped for a thread that is gone (deleted, or
   * absent from T3 and no longer tracked: one a bot tracks may only be missing from a snapshot for now,
   * and what is kept per thread, e.g. the runs last seen busy, must survive that), and, for what only
   * de-duplicates a log line or caches a read, also once it settled (or was archived with that stall
   * handled). A thread moved to the Settled section counts as gone. Run at the start of every pass.
   */
  function pruneThreadCaches(tracked) {
    const trackedIds = new Set(tracked.map((t) => t.threadId));
    // A thread in the Settled section is gone for the watcher until it comes back (its last wake went with it).
    const gone = (id) => {
      if (ctx.retire.isSettled(id)) return true;
      const live = liveById.get(id);
      return live ? Boolean(live.deletedAt) : !trackedIds.has(id);
    };
    const { stepIn, snapshot, limits, pauses, cap, keepOpen } = ctx;
    for (const part of [stepIn, snapshot, limits, pauses, keepOpen, ...botParts(ctx)]) part.prune(gone, idOfKey);
    // Prune persisted per-thread state; keep entries for threads still owed a final wake.
    const keepForFinal = new Set(state.finalWatch ?? []);
    let pruned = false;
    for (const map of [...BOT_MAPS, "userSeen", "limitArms"]) {
      const obj = state[map];
      if (!obj || typeof obj !== "object") continue;
      for (const id of Object.keys(obj)) {
        if (!gone(id) || keepForFinal.has(id)) continue;
        delete obj[id];
        pruned = true;
      }
    }
    // A thread's wake cap count (cap.js) outlives a settle: a thread settled and reopened within the window keeps it.
    // Dropped once the thread is deleted or untracked, or the count is past any window (cap.stale).
    for (const id of Object.keys(state.wakeCap ?? {})) {
      const live = liveById.get(id);
      const deleted = live ? Boolean(live.deletedAt) : !trackedIds.has(id);
      if (!deleted && !cap.stale(id)) continue;
      delete state.wakeCap[id];
      pruned = true;
    }
    // Kept while the thread shows, tracked in this pass or not: a claim forgotten would be applied again (claims.js).
    for (const id of Object.keys(state.claims ?? {})) {
      if (trackedIds.has(id) || (liveById.has(id) && !liveById.get(id).deletedAt)) continue;
      delete state.claims[id];
      pruned = true;
    }
    if (pruned) schedulePersist();
  }

  /** The watcher's first start, never later than now: a clock set back must not make every new state look old. */
  function notBeforeNow() {
    const created = Date.parse(state.createdAt ?? "");
    if (Number.isFinite(created) && created > nowMs()) {
      state.createdAt = isoNow();
      schedulePersist();
    }
    return state.createdAt;
  }

  /** Pause wakes (lib/watcher/core/pause/controller.js) not yet in flight; one for a bot without a webhook is recorded. */
  function planPauseWakes(items, config) {
    const out = [];
    for (const item of items) {
      if (inFlight.has(item.threadId)) continue;
      if (!ctx.isConfigured(config, item.bot)) {
        ctx.logNoConfig(item.bot, item.threadId, PAUSED_STATUS);
        ctx.delivery.record(item.threadId, { bot: item.bot, key: item.key, status: PAUSED_STATUS, at: isoNow(), outcome: "no-config", ...(item.covers ? { covers: item.covers } : {}) });
        continue;
      }
      out.push(item);
    }
    return out;
  }

  /** After a delivery or re-send: send what was reached meanwhile, or catch up if the thread moved on. */
  /** A delivery for the thread ended: what comes next. `doneKey`: the state it told, null when another bot has the thread now. */
  function afterFlight(threadId, doneKey) {
    const next = queued.get(threadId);
    queued.delete(threadId);
    if (next && next.key !== doneKey && state.threads[threadId]?.key !== next.key) {
      // Reached while this delivery ran: send it even if the thread has moved on since.
      if (!ctx.canSend()) {
        log("send-skipped-not-owner", { count: 1 });
        return;
      }
      return ctx.delivery.deliver(next);
    }
    const live = liveById.get(threadId);
    const derived = live ? ctx.derive(live) : null;
    if ((derived && state.threads[threadId]?.key !== derived.key && derived.key !== doneKey) || ctx.snapshot.hiddenEnds.get(threadId)?.length) {
      return ctx.evaluate();
    }
  }
  ctx.afterFlight = afterFlight;

  /**
   * What a snooze does to a thread's wakes already decided when it lands (everything planned later is held by
   * wakesHeld):
   * - a wake held for its wake group or the bot's wake pool (`group-held`, `pool-held`) goes out with nothing: it is
   *   recorded as seen (`paused`, keeping what it stands for: `covers`, `unwoken`, `final`) and folded into the
   *   thread's next wake, with the ends folded into it before, so the bot hears of it once the thread is unsnoozed
   *   and never in a wake about another thread. A held run end the bot `read` the thread at or after is told by that
   *   read instead (reads.js). Not while a wake is out carrying it, or it is being released: that
   *   wake decides it when it lands.
   * - a wake sent before the snooze is re-sent no more (`resendEnded`): unsnoozing replays nothing.
   */
  function snoozedHolds(tracked) {
    for (const { bot, threadId } of tracked) {
      const rec = state.threads[threadId];
      if (!rec || inFlight.has(threadId) || !ctx.isSnoozed(threadId)) continue;
      if (rec.outcome === GROUP_HELD || rec.outcome === POOL_HELD || rec.outcome === CAP_HELD) {
        if (ctx.groups.inUse(threadId)) continue;
        // A group or pool-held end the bot `read` the thread at or after: told by that read, not folded (reads.js).
        const readAt = rec.outcome === CAP_HELD ? null : ctx.reads.heldRead(threadId, rec);
        if (readAt) {
          ctx.reads.told(threadId, rec, readAt);
          continue;
        }
        const { payload, heldAt: _heldAt, ...kept } = rec;
        const status = payload?.status ?? rec.status;
        ctx.folds.add(threadId, { key: rec.key, status, at: payload?.at ?? rec.at ?? null, unstarted: rec.unstarted, notice: payload });
        ctx.delivery.record(threadId, { ...kept, bot: rec.bot ?? bot, status, at: isoNow(), outcome: "paused" });
        log("skip-snoozed", { bot: rec.bot ?? bot, threadId, status, held: rec.outcome, folded: true });
      } else if (rec.payload && !rec.resendEnded) {
        state.threads[threadId] = { ...rec, resendEnded: "snoozed" };
        schedulePersist();
      }
    }
  }

  /**
   * A wake held for its group, the bot's pool or the thread's cap that went stale meanwhile (the bot stopped, settled
   * or archived the thread after it: stale.js) is dropped (recorded `dropped-stale`, which counts as told): it is never
   * carried in another wake nor released. Not while a wake is out carrying or releasing it: that wake decides it.
   */
  function staleHolds(tracked) {
    for (const { bot, threadId } of tracked) {
      const rec = state.threads[threadId];
      // Ends a stop mark dropped are kept while the thread's record could still come back with them (below).
      if (stopDroppedFolds.has(threadId) && ![STALE_DROPPED, GROUP_HELD, POOL_HELD, CAP_HELD].includes(rec?.outcome)) stopDroppedFolds.delete(threadId);
      // Ends folded for the thread's next wake that went stale the same way: that wake carries them no more.
      if (!inFlight.has(threadId)) {
        const dropped = ctx.folds.dropStale(threadId);
        if (dropped.length) {
          log("skip-stale-thread", { bot, threadId, folded: dropped.length });
          const byStop = dropped.filter((e) => STOP_REASONS.has(staleReason({ key: e.key, payload: { status: e.status, at: e.at }, ...(e.startedAt ? { runStartedAt: e.startedAt } : {}) }, liveById.get(threadId), ctx.botMarks.get(threadId))));
          if (byStop.length) stopDroppedFolds.set(threadId, [...(stopDroppedFolds.get(threadId) ?? []), ...byStop]);
        }
      }
      // Dropped on a stop mark that is gone again (the stop failed and put the mark back as it was) while the thread
      // still shows that state: not stale after all, so the record goes and the planner sends it. A mark a later `send`
      // took off leaves the thread showing a newer state, so nothing comes back then.
      if (rec?.outcome === STALE_DROPPED && rec.payload && STOP_REASONS.has(rec.reason) && !inFlight.has(threadId)) {
        const live = liveById.get(threadId);
        const mark = ctx.botMarks.get(threadId);
        // A `stopped-thread` drop comes back only for a stop that failed, which takes its mark back within the command's
        // run: not once the bot reopened the thread after it (`send`, `unsettle`; the lane may clear `reopenedAt` again
        // as it moves the thread back), nor for a mark gone long after the stop. The thread may still show that end.
        const reopenedSince = rec.reason === "stopped-thread" && (Date.parse(mark?.reopenedAt ?? "") >= Date.parse(rec.at ?? "") || !(ctx.nowMs() - Date.parse(rec.stoppedAt ?? "") <= STOP_UNDO_MS));
        if (live && !reopenedSince && !staleReason({ key: rec.key, payload: rec.payload }, live, mark) && ctx.derive(live)?.key === rec.key) {
          // A held wake comes back held, with what it was combined with (its count, the ends folded into it).
          if (rec.heldRecord) ctx.delivery.record(threadId, rec.heldRecord);
          else delete state.threads[threadId];
          for (const e of [...(rec.foldsDropped ?? []), ...(stopDroppedFolds.get(threadId) ?? [])]) ctx.folds.add(threadId, { ...e, notice: e });
          stopDroppedFolds.delete(threadId);
          schedulePersist();
          log("stale-drop-undone", { bot: rec.bot ?? bot, threadId, status: rec.payload.status ?? rec.status, reason: rec.reason });
        }
        continue;
      }
      if (!rec?.payload || inFlight.has(threadId) || ![GROUP_HELD, POOL_HELD, CAP_HELD].includes(rec.outcome) || ctx.groups.inUse(threadId)) continue;
      const reason = staleReason({ key: rec.key, payload: rec.payload }, liveById.get(threadId), ctx.botMarks.get(threadId));
      if (!reason) continue;
      const { heldAt: _heldAt, ...kept } = rec;
      // On a stop mark, which a failed stop takes back: kept to put back as it was (see above).
      const undo = STOP_REASONS.has(reason) ? { heldRecord: rec, ...(stopDroppedFolds.has(threadId) ? { foldsDropped: stopDroppedFolds.get(threadId) } : {}) } : {};
      const stopAt = reason === "stopped-thread" ? { stoppedAt: ctx.botMarks.get(threadId)?.stoppedAt } : {};
      ctx.delivery.record(threadId, { ...kept, bot: rec.bot ?? bot, at: isoNow(), outcome: STALE_DROPPED, reason, ...stopAt, ...undo });
      log("skip-stale-thread", { bot: rec.bot ?? bot, threadId, status: rec.payload.status ?? rec.status, held: rec.outcome, reason });
    }
  }

  /** threadId -> folded ends a stop mark dropped (staleHolds), to put back if the stop fails */
  const stopDroppedFolds = new Map();

  /** Reasons for a stale drop that rest on the bot's stop mark, which a failed stop takes back. */
  const STOP_REASONS = new Set(["stopped-after", "stopped-on-purpose", "stopped-thread"]);
  /** How long after a stop its mark can be taken back by the stop failing (the command's run, with room to spare). */
  const STOP_UNDO_MS = 10 * 60_000;

  /** @returns {Promise<void>} settles when the deliveries started by this call finish */
  function evaluate() {
    if (!ctx.snapshot.haveSnapshot) return Promise.resolve();
    const all = ctx.deps.readTracked();
    // This pass's config first: the marks below read each bot's wake policy from it.
    const config = ctx.deps.readConfig();
    ctx.config = config;
    ctx.stallMs = stallMsFor(config);
    ctx.jobHoldMs = jobHoldMsFor(config);
    ctx.monitorHoldMs = monitorHoldMsFor(config);
    ctx.worktreeStallMs = worktreeStallMsFor(config);
    ctx.groupHoldMs = groupHoldMsFor(config);
    const settings = typeof ctx.deps.readSettings === "function" ? (() => { try { return ctx.deps.readSettings(); } catch { return undefined; } })() : undefined;
    ctx.poolDefault = settings ? defaultPoolSeconds(settings) : undefined;
    ctx.botMarks = botMarksOf(ctx, all);
    applyClaims(ctx, all);
    // Before anything leaves for the Settled section: a settled thread may still be owed a final wake.
    ctx.finals.startFinalWatch(all);
    // Before anything leaves for the Settled section: a thread T3 settled with an end the bot hasn't heard of yet gets
    // that end as a final wake first (a settle is never the thread moving on).
    ctx.finals.watchSettles(all, { baseline: baselinePending });
    // From here on only the active threads: a settled one is polled, checked and woken for no more.
    const tracked = ctx.retire.partition(all);
    ctx.activeIds = tracked.map((t) => t.threadId);
    pruneThreadCaches(all);
    stats.trackedThreads = all.length;
    stats.activeThreads = tracked.length;
    stats.settledThreads = ctx.retire.count();
    ctx.groups.setTracked(tracked);
    const baselinePass = baselinePending;
    const takeovers = ctx.takeoverOn ? ctx.stepIn.scanUserMessages(tracked) : {};
    // This pass's takeovers, for the parts that look per thread without reading takeover.json each time (groups.js).
    ctx.passTakeovers = takeovers;
    if (!baselinePending) snoozedHolds(tracked);
    if (!baselinePending) staleHolds(tracked);
    // Before the planner: a turn the pause took over holds the thread's usual wake in this pass.
    const paused = baselinePending
      ? { hold: new Set(), items: [] }
      : ctx.pauses.plan(tracked, config, takeovers, (id) => ctx.wakesHeld(takeovers, id) || ctx.stepIn.checking(id), settings);
    ctx.pauseHeld = paused.hold;
    // Before the planner: a limit stop is armed to resume before its wake goes out, so the wake says so.
    ctx.armHeld = baselinePending ? new Set() : ctx.limits.planLimitArms(tracked, takeovers);
    // Held completions a user follow-up superseded (leftover servers still out) are revived before hidden ends are planned.
    if (!baselinePending) ctx.tasks.logHolds(tracked);
    // Before the planner: a run end recorded here unblocks the thread's newer state in this pass.
    const hiddenSends = ctx.snapshot.haveSnapshot && !baselinePending ? ctx.snapshot.planHiddenEnds(tracked, config, takeovers) : [];
    ctx.snapshot.saveHiddenRuns();
    ctx.snapshot.saveBusyRuns();
    // A wake waiting out its settle window whose state the thread has left: folded, before anything newer is planned.
    const settled = baselinePending ? [] : ctx.settle.reconcile(tracked);
    const { send: plannedNow, record: recorded } = planNotifications({
      tracked,
      liveById,
      state,
      baseline: baselinePending,
      notBefore: notBeforeNow(),
      nowIso: isoNow(),
      stallMs: ctx.stallMs,
      monitorHoldMs: ctx.monitorHoldMs,
      pendingWork: ctx.pendingOf,
      activitySince: ctx.tasks.activitySince,
      heldSince: ctx.tasks.heldSince,
      waitUntil: ctx.waits.until,
      endPending: ctx.snapshot.endPending,
      isConfigured: (bot) => ctx.isConfigured(config, bot),
      woken: ctx.woken.wasWoken,
      told: ctx.woken.toldOfRun,
      runOrdinal: ctx.runOrdinal,
      hold: (threadId) =>
        (ctx.stepIn.checking(threadId) || ctx.snapshot.heldByHiddenEnd(threadId) || ctx.pauseHeld.has(threadId) || ctx.armHeld.has(threadId) ? "checking" : null) ??
        (ctx.wakesHeld(takeovers, threadId) ? "paused" : null),
    });
    const planned = [...plannedNow, ...settled.filter((item) => !plannedNow.some((p) => p.threadId === item.threadId))];
    const ids = Object.keys(recorded);
    if (baselinePending) {
      baselinePending = false;
      log("baseline", { threads: ids.length });
      schedulePersist(); // even when empty: keeps createdAt, so a restart catches up instead of re-baselining
    }
    for (const id of ids) {
      const was = state.threads[id];
      // An unstarted cancel recorded on its own, or folded into the record before it (same key, new `covers`).
      const unstartedKey =
        recorded[id].outcome === "unstarted" ? recorded[id].key : was?.key === recorded[id].key && recorded[id].covers && was.covers !== recorded[id].covers ? recorded[id].covers : null;
      if (unstartedKey) {
        const live = liveById.get(id);
        log("skip-unstarted", { bot: recorded[id].bot, threadId: id, runId: live?.latestRunId ?? null });
        ctx.folds.add(id, { key: unstartedKey, status: statusOfKey(unstartedKey), at: live?.latestRunCompletedAt ?? null, unstarted: true });
      }
      state.threads[id] = recorded[id];
      if (recorded[id].outcome === "no-config") {
        ctx.logNoConfig(recorded[id].bot, id, recorded[id].status);
      } else if (recorded[id].outcome === "duplicate") {
        log("duplicate-wake-blocked", { bot: recorded[id].bot, threadId: id, status: recorded[id].status, key: recorded[id].key });
      }
    }
    if (ids.length) schedulePersist();
    const extra = [];
    if (!baselinePass) {
      if (ctx.jobs.on) extra.push(...ctx.jobs.maintainJobHolds(tracked, config));
      if (ctx.worktreeStall.on) extra.push(...ctx.worktreeStall.maintainWorktreeStalls(tracked, config));
      extra.push(...ctx.finals.planFinalWakes(tracked, config, takeovers));
      ctx.finals.saveFinalWatch();
      extra.push(...ctx.finals.planUnwokenStalls(tracked, config, new Set(planned.map((item) => item.threadId))));
      extra.push(...planPauseWakes(paused.items, config));
      // A folded limit or pause notice whose resume never came: sent after all.
      extra.push(...ctx.notices.planOverdue(tracked, config).filter((item) => !extra.some((x) => x.threadId === item.threadId)));
      // A held group member whose group has no one left working, or held past the cap: sent by itself.
      extra.push(...ctx.groups.planRelease(config, (id) => extra.some((x) => x.threadId === id)));
      // A wake the thread's cap held whose window has room again: sent (with how many it stands for).
      extra.push(...ctx.cap.planRelease(tracked, config, (id) => extra.some((x) => x.threadId === id) || planned.some((x) => x.threadId === id)));
    }
    // An unwoken stall stands in for whatever the planner keeps planning (and something keeps holding).
    const extraFor = new Set(extra.map((item) => item.threadId));
    // A run end (or stall) still in its settle window waits (re-checked when due).
    const send = ctx.settle.filter(planned);
    for (const item of [...hiddenSends, ...send, ...extra]) item.unstarted = ctx.delivery.endedUnstarted(item.threadId, item.key, item.payload?.status);
    const pending = hiddenSends.filter((item) => !inFlight.has(item.threadId));
    for (const item of send) {
      if (extraFor.has(item.threadId)) continue;
      // An unwoken stall that went out stands in for this turn's wake. Not for the idle reminder of a turn whose stall
      // never reached the bot (its delivery given up on): that reminder is then all the bot gets, once.
      const prev = state.threads[item.threadId];
      const reminder = item.payload?.status === IDLE_UNSETTLED_STATUS && prev?.outcome === "failed";
      if (prev?.unwoken && !reminder && runOfKey(prev.key) !== null && runOfKey(prev.key) === runOfKey(item.key)) continue;
      if (inFlight.has(item.threadId)) queued.set(item.threadId, item);
      else pending.push(item);
    }
    // Planned again on every pass, so never queued behind a delivery.
    for (const item of extra) {
      if (!inFlight.has(item.threadId) && !pending.some((p) => p.threadId === item.threadId)) pending.push(item);
      // A worktree stall is decided when planned: one left out here is planned again next pass, not lost.
      else if (item.worktreeStall) ctx.worktreeStall.putBack(item);
    }
    // One delivery per thread per pass: a re-send waits while another wake of its thread goes out (or is held) this
    // pass, planned again next pass. Both would pass the thread's wake cap (cap.js) before either is counted.
    const due = ctx.resends.planResends(tracked, takeovers).filter((r) => !pending.some((p) => p.threadId === r.threadId));
    if ((pending.length || due.length) && !ctx.canSend()) {
      log("send-skipped-not-owner", { count: pending.length + due.length });
      // A worktree stall is decided when planned: not sent, it is planned again once this watcher may send.
      for (const item of pending) if (item.worktreeStall) ctx.worktreeStall.putBack(item);
      return Promise.resolve();
    }
    return Promise.all([...pending.map(ctx.delivery.deliver), ...due.map(ctx.resends.resend)]).then(() => {});
  }

  ctx.evaluate = () => evaluate();
  return evaluate;
}
