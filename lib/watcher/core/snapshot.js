// Over 400 lines: the view, its sequence rule and the hidden runs found behind a newer one are one reconcile step over
// the same maps (seqById, lastRun, revived, hiddenEnds); planHiddenEnds and lookUpRunEnd read and write all of them.
import { awaitedWork, hasPendingHold, isCommandCapOnly, isHeldForPendingWork, isUnstartedEnd, STOPPED_RUN_STATUSES } from "../../wake/derive.js";
import { endedBeforeClaim } from "./claims.js";
import { decidedRunBefore, userSupersededCommandCapHold } from "./planning.js";
import { isShellThreadSettled } from "../../shell-thread.js";
import { LIMIT_STATUS, wakeReason } from "../../wake/statuses.js";
import { BUSY_RUN_STATUSES, runLimitStop, TERMINAL_RUN_STATUSES } from "../../wake/run-status.js";
import { HIDDEN_RUN_RECHECK_MS, MAX_DELIVERY_ROUNDS, USER_RECHECK_MS } from "./constants.js";
import { laterRunStarted, newerRunRecorded, unstartedEndAfter } from "./runs.js";

/**
 * The watcher's view of T3's threads (`liveById`): HTTP shell snapshots and stream values reconciled by
 * sequence, and the runs that ended unseen behind a newer one (hidden runs), looked up in the projection
 * and sent before anything newer. See createWatcherCore (lib/watcher/core/index.js) for the rules.
 * @param {object} ctx the core's shared context
 */
export function createSnapshot(ctx) {
  const { deps, state, log, liveById, nowMs, isoNow, schedulePersist } = ctx;
  /** threadId -> sequence of the version in liveById (or of its removal) */
  const seqById = new Map();
  /** threadId -> { runId, busy } of the latest run last seen */
  const lastRun = new Map();
  /** threadId -> a run end handed back while still the latest (reviveEnd): looked up once the shell moves past it */
  const revived = new Map();
  /** threadId -> runs that ended unseen behind a newer run, oldest first */
  const hiddenEnds = new Map();
  let haveSnapshot = false;

  /** Note that T3 was heard from (rides along with every other write; the pid record has it too). */
  function noteSeen() {
    state.lastSeenAt = isoNow();
  }

  const seqOf = (v) => (v !== null && v !== undefined && Number.isFinite(Number(v)) ? Number(v) : -Infinity);
  /** @returns {boolean} false when a newer version (or removal) is already known */
  const put = (thread, seq) => {
    if ((seqById.get(thread.id) ?? -Infinity) > seq) return false;
    liveById.set(thread.id, thread);
    seqById.set(thread.id, seq);
    trackRuns(thread);
    // Every shell version, evaluated or not: one showing the run's recovery changed ends the watcher's own ack.
    ctx.limits.noteLimitShell(thread);
    // Remember a completed run seen held for pending work: a completion planned or queued
    // before that, and sent after the thread moved on, would otherwise go out for a resumed thread.
    // The work's activity first, whether or not a watch's cap has passed: that cap counts from when the hold was
    // first seen (kept across a restart) for a thread without timestamps.
    if (isHeldForPendingWork(thread, awaitedWork(ctx.pendingOf(thread)))) ctx.tasks.noteTaskActivity(thread);
    if (thread.status === "completed" && ctx.isHeld(thread)) ctx.tasks.markHeld(thread.id, `completed:${thread.latestRunId}`);
    return true;
  };

  /**
   * T3 queues a follow-up as the new latest run while the current one still runs, so the shell
   * goes running(7) -> queued(8, active 7) -> running(8) and never shows run 7's end. A run last
   * seen busy that is no longer the latest ended (or will end) unseen.
   */
  function trackRuns(thread) {
    const prev = lastRun.get(thread.id);
    const latest = thread.latestRunId ?? null;
    const active = thread.activeRunId ?? null;
    const q = hiddenEnds.get(thread.id) ?? [];
    // `started`: the run is known to have started (seen going, or a start time): its end will come.
    const enqueue = (runId, started = false) => {
      if (runId && runId !== latest && !q.some((h) => h.runId === runId)) q.push({ runId, attempts: 0, lag: 0, notBefore: 0, started });
    };
    // The run still going behind a newer latest one (also on first sight, e.g. after a restart).
    enqueue(active, true);
    // On first sight, the runs the previous watcher still had to look up (one may have ended while it was down),
    // and the run it last saw busy as the latest: superseded while no watcher ran, its end was never seen.
    if (!prev) {
      for (const runId of state.hiddenRuns?.[thread.id] ?? []) enqueue(runId);
      enqueue(state.busyRuns?.[thread.id]);
    }
    if (prev?.busy) enqueue(prev.runId, prev.started);
    const back = revived.get(thread.id);
    if (back && back !== latest) {
      revived.delete(thread.id);
      // Recorded meanwhile, or waiting out its settle window (which folds it once the thread has moved on): decided.
      const key = `completed:${back}`;
      if (state.threads[thread.id]?.key !== key && state.settling?.[thread.id]?.key !== key) enqueue(back, true);
    }
    for (const h of q) {
      if (active === h.runId) {
        h.started = true;
        h.seenActive = true;
        h.activeNow = true;
      } else if (h.activeNow) {
        h.activeNow = false;
        h.notBefore = 0; // just ended: look it up now
      }
    }
    // Work seen holding while a run's end is still unknown: that end is held, even if the work is
    // gone by the time the end is looked up (unless nothing came of it, see planHiddenEnds).
    if (hasPendingHold(ctx.holding(thread))) for (const h of q) ctx.tasks.markHeld(thread.id, `completed:${h.runId}`);
    if (q.length) {
      q.sort((a, b) => ctx.runOrdinal(a.runId) - ctx.runOrdinal(b.runId));
      hiddenEnds.set(thread.id, q);
    }
    lastRun.set(thread.id, {
      runId: latest,
      busy: active === latest || BUSY_RUN_STATUSES.has(thread.status),
      started: active === latest || Boolean(thread.latestRunStartedAt),
    });
  }

  /**
   * The runs in hiddenEnds, kept in the state file (`hiddenRuns`): one that ends while no watcher runs
   * is still looked up after a restart, when the shell no longer shows it.
   */
  function saveHiddenRuns() {
    const runs = {};
    for (const [threadId, q] of hiddenEnds) {
      const ids = q.filter((h) => !h.done).map((h) => h.runId);
      if (ids.length) runs[threadId] = ids;
    }
    if (JSON.stringify(runs) === JSON.stringify(state.hiddenRuns ?? {})) return;
    if (Object.keys(runs).length) state.hiddenRuns = runs;
    else delete state.hiddenRuns;
    schedulePersist();
  }

  /**
   * Each thread's latest run last seen busy, kept in the state file (`busyRuns`): if a newer run takes
   * its place while no watcher runs, trackRuns looks its end up after the restart.
   */
  function saveBusyRuns() {
    const runs = {};
    for (const [threadId, r] of lastRun) if (r.busy && r.runId) runs[threadId] = r.runId;
    if (JSON.stringify(runs) === JSON.stringify(state.busyRuns ?? {})) return;
    if (Object.keys(runs).length) state.busyRuns = runs;
    else delete state.busyRuns;
    schedulePersist();
  }

  /**
   * A run end of the thread still to be looked up or sent: "started" when that run is known to have started (its end is
   * the wake for the turn), "unknown" when none is yet (a run only queued may still be cancelled unstarted), else null.
   */
  function endPending(threadId) {
    const q = (hiddenEnds.get(threadId) ?? []).filter((h) => !h.done && !h.unstarted);
    if (q.some((h) => h.started)) return "started";
    return q.length ? "unknown" : null;
  }

  /**
   * Newer states wait while the oldest hidden run has ended but its end isn't recorded yet. Not
   * while it still runs (a question or approval in it must get through) or hasn't started.
   */
  function heldByHiddenEnd(threadId) {
    const h = hiddenEnds.get(threadId)?.[0];
    return Boolean(h) && !h.waiting && liveById.get(threadId)?.activeRunId !== h.runId;
  }
  const upsert = (threads, seq) => {
    for (const t of threads ?? []) if (t?.id) put(t, seq);
  };

  function applyHttpSnapshot(shell) {
    const seq = seqOf(shell?.snapshotSequence);
    for (const id of [...seqById.keys()]) {
      if (seqById.get(id) > seq) continue; // the stream is ahead of this snapshot for that thread
      seqById.delete(id);
      liveById.delete(id);
    }
    for (const id of [...liveById.keys()]) if (!seqById.has(id)) liveById.delete(id);
    upsert(shell?.archivedThreads, seq);
    upsert(shell?.threads, seq);
    haveSnapshot = true;
    noteSeen();
  }

  /** @returns {boolean} whether a deferred evaluate is worth scheduling */
  function applyStreamValues(values) {
    let changed = false;
    for (const item of values ?? []) {
      if (item?.kind === "snapshot") {
        const seq = seqOf(item.snapshot?.snapshotSequence);
        upsert(item.snapshot?.archivedThreads, seq);
        upsert(item.snapshot?.threads, seq);
        changed = true;
      } else if (item?.kind === "thread.updated" && item.thread?.id) {
        if (!put(item.thread, seqOf(item.sequence))) continue;
        changed = true;
        const derived = ctx.derive(item.thread);
        if (derived && state.threads[item.thread.id]?.key !== derived.key) ctx.evaluate();
      } else if (item?.kind === "thread.removed" && item.threadId) {
        const seq = seqOf(item.sequence);
        if ((seqById.get(item.threadId) ?? -Infinity) > seq) continue;
        liveById.delete(item.threadId);
        seqById.set(item.threadId, seq); // tombstone: an older snapshot must not bring it back
      }
    }
    // Only once the first snapshot is in: before that, nothing seen is known to have been planned.
    if (haveSnapshot && values?.length) noteSeen();
    return changed;
  }

  /**
   * The run right after hidden run `h` stopped before it started, and it is the thread's latest (T3 numbers a thread's
   * runs in order, `…:ordinal:<n>`): nothing ran after `h`. False when the ids carry no such number.
   */
  const stoppedAfter = (live, q, h) => isUnstartedEnd(live) && ctx.runOrdinal(live.latestRunId) === ctx.runOrdinal(h.runId) + 1 && !laterRunStarted(live, q, h);

  /**
   * Hidden run `h`'s completion is held for pending work: work holds the thread now, or was seen holding while
   * `h`'s end was unknown and something came of it (a run after it is queued or started). Seen holding but gone
   * now with only stopped runs after it: the work ended and started nothing, so the completion is sent.
   */
  const supersededCommandCapHidden = (h, live, holding) =>
    h.status === "completed" &&
    isCommandCapOnly(holding) &&
    userSupersededCommandCapHold(live, h.at) &&
    ctx.runOrdinal(live.latestRunId) === ctx.runOrdinal(h.runId) + 1;

  const heldHidden = (threadId, h, live, q) => {
    if (h.status !== "completed") return false;
    const holding = ctx.holding(live);
    if (supersededCommandCapHidden(h, live, holding)) return false;
    if (hasPendingHold(holding)) return true;
    return Boolean(ctx.tasks.heldSeen.get(threadId)?.has(h.key)) && !stoppedAfter(live, q, h);
  };

  /** Send items for runs that ended unseen; looks their end up first. Holds newer states meanwhile. */
  function planHiddenEnds(tracked, config, takeovers) {
    const out = [];
    const botOf = new Map(tracked.map((t) => [t.threadId, t.bot]));
    for (const [threadId, q] of [...hiddenEnds]) {
      const bot = botOf.get(threadId);
      const live = liveById.get(threadId);
      // Settled, but still owed a final wake after a restart: a run that ended while no watcher ran
      // may be the thread's last finished turn, so its end goes out as that final wake.
      const final = Boolean(live) && isShellThreadSettled(live) && ctx.finals.isWatched(threadId);
      if (!bot || !live || live.deletedAt || (isShellThreadSettled(live) && !final)) {
        hiddenEnds.delete(threadId);
        continue;
      }
      for (;;) {
        while (q.length && (q[0].done || endedBeforeClaim(ctx, threadId, q[0].at) || (q[0].key && state.threads[threadId]?.key === q[0].key))) q.shift(); // recorded, or the former bot's
        const h = q[0];
        if (!h) break;
        if (live.activeRunId === h.runId) break; // still running ahead of the queued one
        if (h.waiting && h.seenActive && !h.activeNow && h.notBefore === 0) h.waiting = false;
        if (!h.status) {
          if (!h.fetching && nowMs() >= h.notBefore) lookUpRunEnd(threadId, h);
          break;
        }
        // Cancelled before it ever started (a follow-up queued behind a run that took its input itself): no turn of its own,
        // so never a wake. Folded into the record of the run before it, when that one is decided, so a later unstarted run is too.
        if (h.unstarted) {
          log("skip-unstarted", { bot, threadId, runId: h.runId, status: h.status });
          ctx.folds.add(threadId, { key: h.key, status: h.status, at: h.at, unstarted: true });
          const rec = state.threads[threadId];
          if (decidedRunBefore(rec, h.runId, ctx.runOrdinal)) ctx.delivery.record(threadId, { ...rec, covers: h.key });
          h.done = true;
          continue;
        }
        const rec = state.threads[threadId];
        // A completion next to a later run that ended without ever starting (a queued follow-up cancelled
        // while this one ran): that run produced no finished turn, so this end is never old news next to
        // it, and is recorded over it, standing for it (`covers`), so the thread's state is the completion.
        // Any end next to a later run recorded as `unstarted` (it never went out): recorded over it, standing for it.
        const covers =
          (h.status === "completed" ? unstartedEndAfter(h, rec, live, ctx.runOrdinal) : null) ??
          (rec?.outcome === "unstarted" && newerRunRecorded(rec, h.runId, ctx.runOrdinal) ? rec.key : null);
        const wakeStatus = h.limit ? LIMIT_STATUS : h.status;
        const base = { bot, key: h.key, status: wakeStatus, at: isoNow(), ...(covers ? { covers } : {}) };
        // A later-numbered run's state is already recorded. If this run ended before that state went out (e.g. its
        // stall went out while the projection still showed this run going), it is old news: dropped. If it ended after
        // (a long run that kept going while follow-ups queued behind it were cancelled, then finished), it is news:
        // sent, but without recording it over that state, which would make the planner send the later state again.
        const keep = !covers && newerRunRecorded(state.threads[threadId], h.runId, ctx.runOrdinal);
        if (keep && !(Date.parse(h.at ?? "") > Date.parse(rec?.sentAt ?? rec?.at ?? ""))) {
          log("hidden-end-superseded", { bot, threadId, runId: h.runId, status: h.status, recorded: rec?.key ?? null });
          q.shift();
          continue;
        }
        // Decided without sending (or kept apart from the later record), then on to the next run.
        const settle = (entry) => {
          if (keep) h.done = true;
          else ctx.delivery.record(threadId, entry);
        };
        if (Date.parse(h.at ?? "") < Date.parse(state.createdAt ?? "")) {
          settle({ ...base, outcome: "baseline" });
        } else if (heldHidden(threadId, h, live, q)) {
          // Work is out: its end starts another run, whose end is the wake (and lists this one). When the runs after
          // this one stopped before it started, it has not taken this one's place: recorded without standing for that
          // stop (no `covers`), so the thread's latest state is still decided once the work ends
          // (planNotifications holds it meanwhile, see isHeldForPendingWork) and that wake lists this end.
          log("hold-pending-work", { bot, threadId, runId: h.runId, hidden: true });
          ctx.folds.add(threadId, { key: h.key, status: wakeStatus, at: h.at, startedAt: h.startedAt });
          const { covers: _covers, ...uncovered } = base;
          settle({ ...(isUnstartedEnd(live) ? uncovered : base), outcome: "delegated-pending" });
        } else if (ctx.wakesHeld(takeovers, threadId)) {
          settle({ ...base, outcome: "paused" });
        } else if (ctx.pauses.coversHiddenEnd(threadId, h.runId, h.status)) {
          // The thread was asked to wrap up for low usage: the pause wake stands for this turn's end.
          settle({ ...base, outcome: "pause-pending" });
        } else if (!ctx.isConfigured(config, bot)) {
          ctx.logNoConfig(bot, threadId, h.status);
          settle({ ...base, outcome: "no-config" });
        } else {
          // The bot's settle window (its wake policy): a newer run has started since this one ended, so the agent
          // carried on by itself and that run's end is the wake. This end is folded into it (`foldedEnds`), not
          // sent. Otherwise it waits out the window (newer states wait behind it, see heldByHiddenEnd).
          h.firstMs ??= nowMs();
          // A `limit` never waits, as for the thread's latest run (its resume is what matters). Once a later run has
          // started, though, the thread has resumed from it: nothing is left to act on, under any wake policy, so it is folded like any end the thread moved past.
          const due = final || h.limit ? null : ctx.settle.dueMs(bot, h.at, h.firstMs);
          if (!final && (due !== null || h.limit) && laterRunStarted(live, q, h) && !supersededCommandCapHidden(h, live, ctx.holding(live))) {
            ctx.delivery.logSkip("skip-moved-on", { bot, threadId, status: wakeStatus, now: live.status ?? null, hidden: true });
            ctx.folds.add(threadId, { key: h.key, status: wakeStatus, at: h.at, startedAt: h.startedAt });
            settle({ ...base, outcome: "folded" });
            continue;
          }
          if (due !== null && nowMs() < due) {
            ctx.settle.recheckAt(threadId, due);
            break;
          }
          out.push({
            bot,
            threadId,
            key: h.key,
            // Not the thread's latest state: delivery sends it even though the thread has moved on.
            hiddenEnd: true,
            ...(supersededCommandCapHidden(h, live, ctx.holding(live)) ? { supersededCommandCap: true } : {}),
            ...(h.startedAt ? { runStartedAt: h.startedAt } : {}),
            ...(keep ? { hidden: h } : {}),
            ...(covers ? { covers } : {}),
            ...(final ? { final: true } : {}),
            payload: {
              bot,
              threadId,
              title: live.title ?? null,
              projectId: live.projectId ?? null,
              status: wakeStatus,
              reason: wakeReason(wakeStatus),
              at: h.at ?? isoNow(),
              // A later run is the thread's latest, so T3 arms nothing for this one: it resumes only if already armed.
              ...(h.limit ? { resetAt: h.limit.resetAt, autoResume: h.limit.autoResume, resumeAt: h.limit.autoResume ? h.limit.resetAt : null } : {}),
              ...(final ? { final: true } : {}),
            },
          });
          break;
        }
      }
      if (!q.length) hiddenEnds.delete(threadId);
    }
    return out;
  }

  function lookUpRunEnd(threadId, h) {
    const drop = (reason) => {
      log("run-end-unknown", { threadId, runId: h.runId, reason });
      const q = hiddenEnds.get(threadId) ?? [];
      const i = q.indexOf(h);
      if (i >= 0) q.splice(i, 1);
      if (!q.length) hiddenEnds.delete(threadId);
      Promise.resolve().then(() => ctx.evaluate());
    };
    if (typeof deps.fetchProjection !== "function") return drop("no-projection");
    h.fetching = true;
    Promise.resolve()
      .then(() => deps.fetchProjection(threadId))
      .then((projection) => {
        h.fetching = false;
        const run = (projection?.runs ?? []).find((r) => r?.id === h.runId);
        if (!run) return drop("not-found");
        if (run.startedAt) h.started = true;
        if (!TERMINAL_RUN_STATUSES.has(run.status)) {
          // Not ended yet (still queued behind another run), or the projection lags the shell.
          // Keep it and look again; newer states aren't held for it meanwhile.
          const soon = h.seenActive && !h.activeNow && h.lag < 5;
          h.lag++;
          h.waiting = true;
          const wait = soon ? USER_RECHECK_MS : HIDDEN_RUN_RECHECK_MS;
          h.notBefore = nowMs() + wait;
          deps.later?.(wait, () => ctx.evaluate());
          return ctx.evaluate();
        }
        h.waiting = false;
        h.status = run.status;
        h.key = `${run.status}:${h.runId}`;
        h.at = run.completedAt ?? null;
        // When it started: the bot's stop of this run is told from it once a newer run is the latest (stale.js).
        h.startedAt = run.startedAt ?? null;
        // Only when the projection says so (`startedAt: null`): a run end without the field is sent as before.
        h.unstarted = STOPPED_RUN_STATUSES.has(run.status) && run.startedAt === null;
        // Stopped on the usage limit: wakes as `limit`, as it would as the latest run (still keyed `failed`).
        h.limit = run.status === "failed" ? runLimitStop(projection, h.runId) : null;
        return ctx.evaluate();
      })
      .catch((e) => {
        h.fetching = false;
        h.attempts++;
        log("run-end-lookup-failed", { threadId, runId: h.runId, error: e?.message ?? String(e) });
        if (h.attempts >= MAX_DELIVERY_ROUNDS) return drop("lookup-failed");
        h.notBefore = nowMs() + USER_RECHECK_MS;
        deps.later?.(USER_RECHECK_MS, () => ctx.evaluate());
      });
  }

  /** Drop what is kept for threads that are gone (see pruneThreadCaches). */
  function prune(gone) {
    for (const map of [lastRun, revived]) for (const id of [...map.keys()]) if (gone(id)) map.delete(id);
  }

  /**
   * A run end held back (by the low-usage pause) while it was the thread's latest, and handed back once the thread
   * had gone on to a later run: looked up and planned like any end found behind a newer run, so it isn't lost (the
   * planner only sees the latest run). While the shell still shows it as the latest, the planner has it already; it
   * is kept in `revived` until the shell moves past it, when trackRuns looks it up (unless it was recorded meanwhile:
   * a recorded end is skipped by planHiddenEnds).
   */
  function reviveEnd(threadId, runId) {
    const live = liveById.get(threadId);
    if (!runId || !live) return;
    if (live.latestRunId === runId) {
      revived.set(threadId, runId);
      return;
    }
    const q = hiddenEnds.get(threadId) ?? [];
    if (q.some((h) => h.runId === runId) || state.threads[threadId]?.key === `completed:${runId}`) return;
    q.push({ runId, attempts: 0, lag: 0, notBefore: 0, started: true });
    q.sort((a, b) => ctx.runOrdinal(a.runId) - ctx.runOrdinal(b.runId));
    hiddenEnds.set(threadId, q);
  }

  return {
    applyHttpSnapshot,
    applyStreamValues,
    reviveEnd,
    hiddenEnds,
    heldByHiddenEnd,
    endPending,
    saveHiddenRuns,
    saveBusyRuns,
    planHiddenEnds,
    prune,
    get haveSnapshot() {
      return haveSnapshot;
    },
  };
}
