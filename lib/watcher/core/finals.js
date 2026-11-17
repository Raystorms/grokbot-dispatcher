import { buildNotifyPayload, isShellThreadSettled, recordCovers } from "./planning.js";
import { isBusy, LIMIT_STATUS, STALLED_STATUS, TERMINAL_RUN_STATUSES } from "../../wake/statuses.js";
import { HELD_STATES } from "../../state/takeover-store.js";
import { newerRunRecorded, runOfKey } from "./runs.js";

/**
 * A record that decided its turn's wake: not one whose delivery gave up (`failed`), after which the
 * final wake is still owed. A final wake that failed itself is not tried again.
 */
export const wokeFor = (rec) => Boolean(rec) && (rec.outcome !== "failed" || Boolean(rec.final));

/**
 * Wakes that catch what the usual ones miss:
 * - a final wake after a restart: a thread settled while its last turn ran across a watcher restart (or
 *   ended while no watcher ran) gets one `final` wake for that turn's end, settled or not;
 * - an unwoken stall: any finished, unsettled thread that got no wake for its turn gets a `stalled` one
 *   (`unwoken`) after the stall window, whatever held it.
 * @param {object} ctx the core's shared context
 */
export function createFinals(ctx) {
  const { deps, state, log, liveById, inFlight, nowMs, isoNow, schedulePersist } = ctx;

  /** threadId -> { runId, ms } a finished turn with no wake was first seen (unwoken stall) */
  const unwokenSeen = new Map();
  /** threadId -> stall deadline (ms) of an unwoken turn a re-check is scheduled for */
  const unwokenTimers = new Map();
  /** stall keys whose unwoken send was logged */
  const unwokenLogged = new Set();

  /** When the previous watcher last heard from T3 (before this one overwrites it). */
  const prevSeenMs = Math.max(-Infinity, ...[state.lastSeenAt, deps.previousSeenAt].map((v) => Date.parse(v ?? "")).filter(Number.isFinite));
  /**
   * threadIds that may get one final wake although settled; found on the first pass (see
   * findFinalWatch) and kept in the state file until decided, so a restart before the wake went out
   * (after `lastSeenAt` moved past the turn's end) doesn't lose it.
   */
  let finalWatch = null;
  const saveFinalWatch = () => {
    const ids = [...(finalWatch ?? [])].sort();
    const was = Array.isArray(state.finalWatch) ? [...state.finalWatch].sort() : [];
    if (ids.join("|") === was.join("|")) return;
    if (ids.length) state.finalWatch = ids;
    else delete state.finalWatch;
    schedulePersist();
  };
  /** On the first pass: the threads owed a final wake (none on a baseline pass). */
  function startFinalWatch(tracked) {
    if (finalWatch !== null) return;
    finalWatch = deps.baseline ? new Set() : findFinalWatch(tracked);
    saveFinalWatch();
  }
  const isWatched = (threadId) => Boolean(finalWatch?.has(threadId));

  // ---- Unwoken turns ---------------------------------------------------------------------------

  /**
   * A finished turn of an unsettled thread with no wake recorded for it: its `stalled` state once the
   * stall window has passed since it ended, else null. Held completions (pending work, background
   * jobs) have their own ceiling and are left to it. A wake that failed to deliver counts as none.
   */
  function unwokenStall(threadId, live, bot) {
    if (!live || live.deletedAt || isShellThreadSettled(live) || live.pendingRuntimeRequest?.id || isBusy(live)) return null;
    const runId = live.latestRunId;
    const { jobHoldActive } = ctx.jobs;
    // Held for background jobs: the cap covers it, and the window starts over once they end.
    if (jobHoldActive(threadId, runId)) unwokenSeen.delete(threadId);
    if (!runId || !TERMINAL_RUN_STATUSES.has(live.status) || ctx.isHeld(live) || jobHoldActive(threadId, runId)) return null;
    const rec = state.threads[threadId];
    const key = `${STALLED_STATUS}:${runId}`;
    // An unstarted cancel recorded while an earlier run's end was to come woke nobody: it waits for that end (sent,
    // it is recorded over this record), and counts as no wake once that end is given up on.
    const unstarted = rec?.outcome === "unstarted";
    if (unstarted && ctx.snapshot.endPending(threadId)) return null;
    if (rec?.key === key || ((runOfKey(rec?.key) === runId || runOfKey(rec?.covers) === runId) && rec.outcome !== "failed" && !unstarted)) return null;
    // The bot is waiting on the thread with --wait (the window starts over when it stops), or its wait
    // already returned this turn's end: it has it.
    const has = bot ? ctx.delivery.botHasIt({ bot, threadId, key: `${live.status}:${runId}` }) : null;
    if (has === "waiting") unwokenSeen.delete(threadId);
    if (has) return null;
    if (unwokenSeen.get(threadId)?.runId !== runId) unwokenSeen.set(threadId, { runId, ms: nowMs() });
    // From when this watcher first saw it so, not from the turn's end: a turn caught up on late (a
    // restart, a slow poll) gets its usual wake first, and only one that stays held gets this one.
    const since = unwokenSeen.get(threadId).ms;
    // Older than the watcher's first start: the baseline's business, never a wake.
    if (Date.parse(live.latestRunCompletedAt ?? "") < Date.parse(state.createdAt ?? "")) return null;
    return { status: STALLED_STATUS, key, at: new Date(since + ctx.stallMs).toISOString(), idleSince: new Date(since).toISOString(), dueMs: since + ctx.stallMs };
  }

  /** @param {Set<string>} planned threads the planner sends to on this pass (no timer for them: that wake is on its way) */
  function planUnwokenStalls(tracked, config, planned) {
    const out = [];
    for (const { bot, threadId } of tracked) {
      const live = liveById.get(threadId);
      // The pause stands in for this turn's wake (its own wake is on its way).
      const stall = ctx.pauseHeld.has(threadId) ? null : unwokenStall(threadId, live, bot);
      if (!stall) {
        unwokenTimers.delete(threadId);
        continue;
      }
      if (nowMs() < stall.dueMs) {
        if (!planned.has(threadId) && !inFlight.has(threadId)) ctx.scheduleAt(unwokenTimers, threadId, stall.dueMs);
        continue;
      }
      if (inFlight.has(threadId)) continue;
      if (!ctx.isConfigured(config, bot)) {
        ctx.logNoConfig(bot, threadId, STALLED_STATUS);
        ctx.delivery.record(threadId, { bot, key: stall.key, status: STALLED_STATUS, at: isoNow(), outcome: "no-config" });
        continue;
      }
      if (!unwokenLogged.has(`${threadId}|${stall.key}`)) {
        unwokenLogged.add(`${threadId}|${stall.key}`);
        log("stall-unwoken", { bot, threadId, runId: live.latestRunId, status: live.status, recorded: state.threads[threadId]?.key ?? null });
      }
      const payload = { ...buildNotifyPayload({ bot, shellThread: live, derived: stall, nowIso: isoNow() }), unwoken: true };
      out.push({ bot, threadId, key: stall.key, unwoken: true, payload });
    }
    return out;
  }

  // ---- Final wakes after a restart -------------------------------------------------------------

  /**
   * Threads whose last turn the previous watcher can't have woken for: still running now (it may end
   * under this watcher settled), or ended after the previous watcher last heard from T3. Each
   * gets one final wake for that turn's end (see planFinalWakes).
   */
  function findFinalWatch(tracked) {
    const tracking = new Set(tracked.map((t) => t.threadId));
    // Left over from a watcher that stopped before sending them.
    const out = new Set((Array.isArray(state.finalWatch) ? state.finalWatch : []).filter((id) => tracking.has(id)));
    // With a run the previous watcher was still looking up: it may have ended while no watcher ran,
    // after the thread's last recorded state went out.
    for (const id of Object.keys(state.hiddenRuns ?? {})) if (tracking.has(id)) out.add(id);
    // Or one it last saw busy that a newer run has since replaced (trackRuns queued its end).
    for (const [id, q] of ctx.snapshot.hiddenEnds) if (tracking.has(id) && q.length) out.add(id);
    const created = Date.parse(state.createdAt ?? "");
    for (const { threadId } of tracked) {
      const live = liveById.get(threadId);
      if (!live || live.deletedAt) continue;
      // Running now, settled or not: it may settle before the turn ends (its PR merges), and then
      // nothing else would wake for that end.
      if (isBusy(live)) {
        out.add(threadId);
        continue;
      }
      const done = Date.parse(live.latestRunCompletedAt ?? "");
      const endedUnseen =
        TERMINAL_RUN_STATUSES.has(live.status) && Number.isFinite(prevSeenMs) && Number.isFinite(done) && done > prevSeenMs && !(done < created);
      // Unsettled too: it may settle before its usual wake goes out, which then is skipped (planFinalWakes
      // lets it go once that end is recorded).
      if (endedUnseen) out.add(threadId);
    }
    if (out.size) log("final-wake-watch", { threads: out.size, lastSeenAt: Number.isFinite(prevSeenMs) ? new Date(prevSeenMs).toISOString() : null });
    return out;
  }

  function planFinalWakes(tracked, config, takeovers) {
    const out = [];
    if (!finalWatch?.size) return out;
    const botOf = new Map(tracked.map((t) => [t.threadId, t.bot]));
    for (const threadId of [...finalWatch]) {
      const bot = botOf.get(threadId);
      const live = liveById.get(threadId);
      if (!bot || !live || live.deletedAt) {
        finalWatch.delete(threadId);
        continue;
      }
      if (isBusy(live)) continue;
      // A run whose end is still being looked up (planHiddenEnds sends it, as the final wake if settled):
      // the recorded state may be a later run's, already sent, which that end hasn't superseded.
      if (ctx.snapshot.hiddenEnds.get(threadId)?.length) continue;
      // Ended unsettled: the usual wakes cover it, once its end is recorded. Until then it is still
      // watched: settled before that wake went out, the usual wake is skipped and this one goes instead.
      if (!isShellThreadSettled(live)) {
        const rec = state.threads[threadId];
        if (wokeFor(rec) && (runOfKey(rec.key) === live.latestRunId || runOfKey(rec.covers) === live.latestRunId)) finalWatch.delete(threadId);
        continue;
      }
      const runId = live.latestRunId;
      if (!runId || !TERMINAL_RUN_STATUSES.has(live.status)) {
        finalWatch.delete(threadId);
        continue;
      }
      const key = `${live.status}:${runId}`;
      const rec = state.threads[threadId];
      // Already sent (or decided) by this watcher or an earlier one: its record, or the wakes kept as sent (a limit
      // stop goes out as `limit`).
      const sent = [live.status, LIMIT_STATUS].some((status) => ctx.delivery.wasWoken(threadId, key, status));
      if ((wokeFor(rec) && recordCovers(rec, key)) || sent || newerRunRecorded(rec, runId, ctx.runOrdinal)) {
        finalWatch.delete(threadId);
        continue;
      }
      if (inFlight.has(threadId)) continue;
      const base = { bot, key, status: live.status, at: isoNow() };
      if (HELD_STATES.has(takeovers[threadId]?.state) || ctx.isSnoozed(threadId)) {
        ctx.delivery.record(threadId, { ...base, outcome: "paused" });
        finalWatch.delete(threadId);
        continue;
      }
      if (!ctx.isConfigured(config, bot)) {
        ctx.logNoConfig(bot, threadId, live.status);
        ctx.delivery.record(threadId, { ...base, outcome: "no-config" });
        finalWatch.delete(threadId);
        continue;
      }
      const derived = { status: live.status, key, at: live.latestRunCompletedAt ?? null };
      out.push({ bot, threadId, key, final: true, payload: { ...buildNotifyPayload({ bot, shellThread: live, derived, nowIso: isoNow() }), final: true } });
    }
    return out;
  }

  /** Drop what is kept for threads that are gone, and the log de-duplication of settled ones (see pruneThreadCaches). */
  function prune(gone, idOf) {
    for (const id of [...unwokenSeen.keys()]) if (gone(id)) unwokenSeen.delete(id);
    for (const key of [...unwokenLogged]) {
      const id = idOf(key);
      const live = liveById.get(id);
      const handled = state.threads[id]?.key === key.slice(id.length + 1);
      if (gone(id) || isShellThreadSettled(live) || (live?.archivedAt != null && handled)) unwokenLogged.delete(key);
    }
  }

  return { startFinalWatch, saveFinalWatch, isWatched, planFinalWakes, unwokenStall, planUnwokenStalls, prune };
}
