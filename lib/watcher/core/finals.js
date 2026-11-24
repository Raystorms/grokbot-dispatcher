// Over 400 lines: which final wake a settled thread is owed, and when it is decided, is one rule set over the same records.
import { buildNotifyPayload } from "../../wake/payload.js";
import { isShellThreadSettled } from "../../shell-thread.js";
import { recordCovers } from "./planning.js";
import { isBusy, PAUSED_STATUS, STALLED_STATUS, TERMINAL_RUN_STATUSES } from "../../wake/statuses.js";
import { noticeFields } from "./folds.js";
import { GROUP_HELD, POOL_HELD } from "./groups.js";
import { CAP_HELD } from "./cap.js";
import { STALE_DROPPED } from "./stale.js";
import { newerRunRecorded, runEndStatus, runOfKey, statusOfKey } from "./runs.js";

/**
 * A record that decided its turn's wake: not one whose delivery gave up (`failed`), after which the
 * final wake is still owed. A final wake that failed itself is not tried again.
 */
export const wokeFor = (rec) => Boolean(rec) && (rec.outcome !== "failed" || Boolean(rec.final));

/**
 * A record that decided its turn's end for good without telling the bot, which a settle doesn't change: from before the
 * watcher started (`baseline`), the user's (`paused`: taken over or snoozed; `handed-back`), no webhook (`no-config`), refused by the
 * bot's end (`rejected-…`), or a final wake already (sent, or given up on: one is never tried again).
 */
export const decidedQuietly = (rec) =>
  Boolean(rec) && (QUIET_OUTCOMES.has(rec.outcome) || String(rec.outcome ?? "").startsWith("rejected") || Boolean(rec.final));
/** See decidedQuietly; `handed-back`: the turn the user ran and handed back, which the handback absorbed. */
const QUIET_OUTCOMES = new Set(["baseline", "paused", "no-config", "handed-back", STALE_DROPPED]);

/** A bot's own settle counts for the settle its thread shows when made at most this long before it (two clocks, one write each). */
const BOT_SETTLE_SLACK_MS = 60_000;

/** Records that hold an end without telling the bot: its wake is still to come (a pool, a group, pending work, jobs). */
const HOLDING_OUTCOMES = new Set([POOL_HELD, GROUP_HELD, CAP_HELD, "delegated-pending", "jobs-pending"]);

/**
 * Wakes that catch what the usual ones miss:
 * - a final wake after a restart: a thread settled while its last turn ran across a watcher restart (or
 *   ended while no watcher ran) gets one `final` wake for that turn's end, settled or not;
 * - a final wake on a settle: a thread T3 settles (its PR merged, the app, the bot) while this watcher runs, or
 *   since the previous one last heard from T3, gets one `final` wake for its turn's end when the bot has not heard
 *   of it, whatever held that end (its settle window, the bot's wake pool or group, pending work, background jobs, a
 *   folded notice): a settle is never the thread moving on. It also carries the ends folded into a next wake that a
 *   settled thread never gets (`foldedEnds`), and goes out for those alone when the turn's end was told (owedWake);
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
  /** threadIds this watcher has seen unsettled (a settle it then sees is one it watched happen) */
  const seenUnsettled = new Set();
  /** threadId -> latest run id whose final wake on a settle was decided (sent or not): not watched again for that run */
  const settleDecided = new Map();
  /** bot -> { threadId: when it last ran `read` on it }, as read on this pass (a file read: once per bot per pass) */
  let readAtMemo = new Map();
  /** threadId -> when the bot settled it itself (the thread store's `botSettledAt`), as of this pass's tracked list */
  let botSettled = new Map();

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
    // A turn nudged to carry on (delivery.js) woke nobody: a nudge that started nothing still gets this wake.
    const nudged = rec?.outcome === "nudged";
    if (rec?.key === key || ((runOfKey(rec?.key) === runId || runOfKey(rec?.covers) === runId) && rec.outcome !== "failed" && !unstarted && !nudged)) return null;
    // The bot is waiting on the thread with --wait (the window starts over when it stops), or its wait
    // already returned this turn's end: it has it.
    const has = bot ? ctx.delivery.botHasIt({ bot, threadId, key: `${live.status}:${runId}` }) : null;
    if (has === "waiting") unwokenSeen.delete(threadId);
    if (has) return null;
    if (unwokenSeen.get(threadId)?.runId !== runId) unwokenSeen.set(threadId, { runId, ms: nowMs() });
    // From when this watcher first saw it so, not from the turn's end: a turn caught up on late (a restart, a slow poll)
    // gets its usual wake first, and only one that stays held gets this one. A deliberate wait (waits.js) still ahead moves
    // the window's start to its end: nothing is expected before then. It still reports idle since then (`idleSince`).
    const since = unwokenSeen.get(threadId).ms;
    const waitUntil = ctx.waits.until(live);
    const from = Number.isFinite(waitUntil) && waitUntil > since ? waitUntil : since;
    // Older than the watcher's first start: the baseline's business, never a wake.
    if (Date.parse(live.latestRunCompletedAt ?? "") < Date.parse(state.createdAt ?? "")) return null;
    return { status: STALLED_STATUS, key, at: new Date(from + ctx.stallMs).toISOString(), idleSince: new Date(since).toISOString(), dueMs: from + ctx.stallMs };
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

  // ---- Final wakes on a settle -----------------------------------------------------------------

  /**
   * The bot has heard of the end `key` (`<status>:<runId>`), or never will: a wake about it went out (toldOfEnd), a
   * `stalled` wake about its run that stood for that turn did (an unwoken stall: toldByUnwokenStall; not a pending-work
   * stall, which said the turn still waited on work), a low-usage pause wake about that run or a later one did (it stands
   * for the turn it took over, and the compaction after), or a record standing for it decided it quietly (decidedQuietly).
   */
  function heard(threadId, key) {
    const rec = state.threads[threadId];
    if (ctx.delivery.toldOfEnd(threadId, key) || (recordCovers(rec, key) && decidedQuietly(rec))) return true;
    const runId = runOfKey(key);
    if (!runId) return false;
    if (ctx.delivery.toldByUnwokenStall(threadId, runId)) return true;
    const pauseRuns = Object.keys(state.woken?.[threadId] ?? {})
      .filter((id) => id.endsWith(`|${PAUSED_STATUS}`))
      .map((id) => id.slice(0, id.lastIndexOf("|")));
    return pauseRuns.some((run) => ctx.runOrdinal(run) >= ctx.runOrdinal(runId));
  }

  /** The bot ran `read` on the thread at or after the end that came at `at`: it has that turn (and may have settled it). */
  function readSince(bot, threadId, at) {
    const end = Date.parse(at ?? "");
    if (!Number.isFinite(end)) return false;
    let readAt;
    if (typeof deps.readAtOf === "function") {
      if (!readAtMemo.has(bot)) readAtMemo.set(bot, deps.readAtOf(bot) ?? {});
      readAt = readAtMemo.get(bot)[threadId];
    } else readAt = deps.lastReadAt?.(bot, threadId);
    const read = Date.parse(readAt ?? "");
    return Number.isFinite(read) && read >= end;
  }

  /** What a folded entry keeps of its notice, as payload fields. */
  const noticeOf = (e) => noticeFields(e, ["unstarted"]);

  /**
   * A settled thread's end that something still holds for a wake to come, about an earlier run than its latest (a pool
   * or group hold, pending work, a job hold, kept on its record or `jobHolds`): folded, so its final wake carries it. The
   * holders let a settled thread's end go without folding it (a settled thread gets no next wake); this is the one place
   * that keeps it. An end of the latest run needs nothing: it is the final wake itself (owedWake).
   */
  function foldHeld(threadId, live) {
    const rec = state.threads[threadId];
    const jh = state.jobHolds?.[threadId];
    const held = [
      ...(rec && HOLDING_OUTCOMES.has(rec.outcome) ? [{ key: rec.key, status: rec.payload?.status ?? rec.status, at: rec.payload?.at ?? rec.at ?? null, notice: rec.payload }] : []),
      ...(jh?.key ? [{ key: jh.key, status: "completed", at: jh.endedAt ?? null }] : []),
    ];
    for (const h of held) {
      // Run ends only (a held stall, job-running, pause or idle reminder is no end of its own).
      if (!TERMINAL_RUN_STATUSES.has(runEndStatus(statusOfKey(h.key))) || runOfKey(h.key) === live.latestRunId || heard(threadId, h.key)) continue;
      if (ctx.folds.forWake(threadId, null).some((e) => e.key === h.key)) continue;
      ctx.folds.add(threadId, h);
    }
  }

  /**
   * The final wake a settled thread is owed, `{ key, status, at, notice, earlier? }`, else null. Its latest run's end,
   * when the bot has not heard of it (a later run recorded, an end from before the watcher started, or one the bot
   * `read` the thread after, counts as heard of); one folded as a notice keeps the notice's fields. Else the newest end
   * of an earlier run folded into a next wake (`foldedEnds`) the bot has not heard of (`earlier`), carrying the rest: a settled thread
   * gets no next wake, so these go out rather than being dropped.
   */
  function owedWake(bot, threadId, live) {
    if (settledByBot(bot, threadId, live)) return null;
    const folds = ctx.folds.forWake(threadId, null);
    const runId = live.latestRunId;
    if (runId && TERMINAL_RUN_STATUSES.has(live.status)) {
      const key = `${live.status}:${runId}`;
      const at = live.latestRunCompletedAt ?? null;
      const before = Date.parse(at ?? "") < Date.parse(state.createdAt ?? "");
      if (!before && !heard(threadId, key) && !newerRunRecorded(state.threads[threadId], runId, ctx.runOrdinal) && !readSince(bot, threadId, at)) {
        return { key, status: live.status, at, notice: noticeOf(folds.find((e) => e.key === key)) };
      }
    }
    // Not the latest run's own end (folded as a notice): that one was passed over above, for good.
    const last = folds.filter((e) => runOfKey(e.key) !== runId && !heard(threadId, e.key)).at(-1);
    return last ? { key: last.key, status: last.status, at: last.at ?? null, notice: noticeOf(last), earlier: true } : null;
  }

  /**
   * The settle the thread shows is the bot's own (`settle`, lib/sessions/thread-actions.js; not one on its behalf, nor T3's on
   * a merge), made once its latest run had ended and the bot had been told of that end (toldOfRun's `endOnly`) or had
   * `read` the thread after it (readSince): it said
   * it is done with that end in view, so the ends folded for it are owed no final wake either. A turn whose end never
   * reached the bot still gets its final wake (it may say the tests failed), even after a pending-work stall of it, and so
   * does a run still going when the bot settled. The bot's mark
   * counts for the settle shown when it is no older than that settle, give or take BOT_SETTLE_SLACK_MS of clock.
   */
  function settledByBot(bot, threadId, live) {
    const by = Date.parse(botSettled.get(threadId) ?? "");
    const end = Date.parse(live?.latestRunCompletedAt ?? "");
    const settled = Date.parse(live?.settledAt ?? "");
    if (!Number.isFinite(by) || !Number.isFinite(end) || isBusy(live) || by < end) return false;
    if (!ctx.delivery.toldOfRun(threadId, live.latestRunId, true) && !readSince(bot, threadId, live.latestRunCompletedAt)) return false;
    return !(Number.isFinite(settled) && settled > by + BOT_SETTLE_SLACK_MS);
  }

  /** The thread's final wake is decided (it is settled): no longer watched, nor watched again for this run. */
  function decide(threadId, live) {
    finalWatch.delete(threadId);
    settleDecided.set(threadId, live.latestRunId ?? null);
  }

  /**
   * Watch `threadId` for its final wake (planFinalWakes), which keeps it active (retire.js) until that is decided.
   * @returns {boolean} whether it was not watched before
   */
  function watch(bot, threadId, live, why) {
    if (finalWatch === null || finalWatch.has(threadId)) return false;
    finalWatch.add(threadId);
    log("final-wake-owed", { bot, threadId, runId: live?.latestRunId ?? null, why });
    return true;
  }

  /**
   * One active thread as of now: unsettled, it is remembered as seen so; settled while this watcher ran (it saw it
   * unsettled) or after the previous watcher last heard from T3, with a turn still going or a final wake owed
   * (owedWake), it is watched for that wake. A thread in the Settled section is left alone (a user's own turn in it
   * stays quiet), and so is one settled before, which the previous watcher dealt with.
   * @returns {boolean} whether it is newly watched
   */
  function noteSettle(bot, threadId, live) {
    if (finalWatch === null || ctx.retire.isSettled(threadId) || !live || live.deletedAt) return false;
    if (!isShellThreadSettled(live)) {
      seenUnsettled.add(threadId);
      settleDecided.delete(threadId);
      return false;
    }
    // The previous watcher's last look unknown: only a settle this watcher saw happen.
    if (!seenUnsettled.has(threadId) && !(Number.isFinite(prevSeenMs) && Date.parse(live.settledAt ?? "") > prevSeenMs)) return false;
    if (settleDecided.has(threadId) && settleDecided.get(threadId) === (live.latestRunId ?? null)) return false;
    // Watched already (a run still going): what holds an earlier end is folded all the same, before its holder lets go.
    foldHeld(threadId, live);
    if (finalWatch.has(threadId)) return false;
    return (isBusy(live) || Boolean(owedWake(bot, threadId, live))) && watch(bot, threadId, live, "settled");
  }

  /**
   * Before the Settled section takes them (retire.js): noteSettle for every tracked thread. On the baseline pass only
   * what is seen unsettled is noted (that pass sends nothing).
   * @param {{ bot: string, threadId: string }[]} tracked every tracked thread
   */
  function watchSettles(tracked, { baseline = false } = {}) {
    readAtMemo = new Map();
    botSettled = new Map(tracked.filter((t) => typeof t.botSettledAt === "string").map((t) => [t.threadId, t.botSettledAt]));
    for (const { bot, threadId } of tracked) {
      const live = liveById.get(threadId);
      if (baseline) {
        if (live && !live.deletedAt && !isShellThreadSettled(live)) seenUnsettled.add(threadId);
      } else noteSettle(bot, threadId, live);
    }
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
      // Its end held for its wake group though settled (groups.js keepsSettled): the group's wake carries it, decided then.
      if (ctx.groups.keepsSettled(threadId)) continue;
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
      const wake = owedWake(bot, threadId, live);
      if (!wake) {
        decide(threadId, live);
        continue;
      }
      // Its own wake, or another wake carrying it (a pool or group release), is on its way: decided once that lands.
      if (inFlight.has(threadId) || ctx.groups.inUse(threadId)) continue;
      const base = { bot, key: wake.key, status: wake.status, at: isoNow() };
      const held = ctx.wakesHeld(takeovers, threadId);
      if (held || !ctx.isConfigured(config, bot)) {
        // The user's thread, or no webhook: nothing goes out, the ends folded for it included.
        if (!held) ctx.logNoConfig(bot, threadId, wake.status);
        if (!wake.earlier) ctx.delivery.record(threadId, { ...base, outcome: held ? "paused" : "no-config" });
        ctx.folds.clear(threadId, ctx.folds.forWake(threadId, null), wake.key);
        decide(threadId, live);
        continue;
      }
      const derived = { status: wake.status, key: wake.key, at: wake.at };
      const payload = { ...buildNotifyPayload({ bot, shellThread: live, derived, nowIso: isoNow() }), ...wake.notice, final: true };
      if (wake.earlier) {
        // About an earlier run than the thread's latest (whose end the bot has): said so, and nothing of the latest run's.
        delete payload.awaiting;
        delete payload.pendingTasks;
        payload.earlierEnd = true;
      }
      out.push({ bot, threadId, key: wake.key, final: true, ...(wake.earlier ? { earlierEnd: true } : {}), payload });
    }
    return out;
  }

  /** Drop what is kept for threads that are gone, and the log de-duplication of settled ones (see pruneThreadCaches). */
  function prune(gone, idOf) {
    for (const id of [...unwokenSeen.keys()]) if (gone(id)) unwokenSeen.delete(id);
    for (const id of [...seenUnsettled]) if (gone(id)) seenUnsettled.delete(id);
    for (const id of [...settleDecided.keys()]) if (gone(id)) settleDecided.delete(id);
    for (const key of [...unwokenLogged]) {
      const id = idOf(key);
      const live = liveById.get(id);
      const handled = state.threads[id]?.key === key.slice(id.length + 1);
      if (gone(id) || isShellThreadSettled(live) || (live?.archivedAt != null && handled)) unwokenLogged.delete(key);
    }
  }

  /**
   * Read-only check used by merge-watch coordination: whether this thread currently owes a final wake (or will as soon
   * as its PR merge settles it). Refreshes `readAtMemo` for `bot` so a recent `read` is seen immediately.
   */
  function wouldWakeOnSettle(bot, threadId, live) {
    if (!live || live.deletedAt) return false;
    readAtMemo.delete(bot);
    if (owedWake(bot, threadId, live)) return true;
    const rec = state.threads[threadId];
    if (rec && HOLDING_OUTCOMES.has(rec.outcome) && TERMINAL_RUN_STATUSES.has(runEndStatus(statusOfKey(rec.key))) && !heard(threadId, rec.key)) {
      return true;
    }
    const jh = state.jobHolds?.[threadId];
    return Boolean(jh?.key && !heard(threadId, jh.key));
  }

  return { startFinalWatch, saveFinalWatch, isWatched, watch, noteSettle, watchSettles, heard, wouldWakeOnSettle, planFinalWakes, unwokenStall, planUnwokenStalls, prune };
}
