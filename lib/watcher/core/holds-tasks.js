import { awaitedWork, holdsForMonitorCap, isCommandCapOnly, isHeldForPendingWork, monitorCapSinceMs, stallSinceMs } from "../../wake/derive.js";
import { isShellThreadSettled } from "../../shell-thread.js";
import { userSupersededCommandCapHold } from "./planning.js";
import { MAX_TIMER_MS } from "./constants.js";

/**
 * Completions held for pending work (the backend's `events.pendingWork`: a delegated task, a background command
 * or watch the agent waits on; see holdingWork in lib/wake/derive.js): which completions were seen held (so one planned
 * before that is never sent for a resumed thread), the work activity the stall window counts from, the
 * hold/release log lines, and a timer for when a held completion's stall window (or a watch's cap) ends.
 * Backend-neutral: what holds comes from ctx.holding.
 * @param {object} ctx the core's shared context
 */
export function createTaskHolds(ctx) {
  const { deps, state, log, liveById, nowMs, schedulePersist } = ctx;
  /** threadId -> { runId, at, completed } the wake being held for pending work (logged once); `completed`: a run's end, not a queued or stopped run */
  const heldForTask = new Map();
  /** threadId -> completion keys (`completed:<runId>`) seen held for pending work (see put), newest last */
  const heldSeen = new Map();
  const markHeld = (threadId, key) => {
    const keys = heldSeen.get(threadId) ?? new Set();
    keys.delete(key);
    keys.add(key);
    while (keys.size > 20) keys.delete(keys.values().next().value);
    heldSeen.set(threadId, keys);
  };
  /** threadId -> { runId, sig, atMs }: the pending work holding a completion, and when it last changed */
  const taskActivity = new Map();
  /** threadId -> stall deadline (ms) a re-check is scheduled for */
  const stallTimers = new Map();
  /** threadId -> { runId, atMs }: the work's processes last seen busy (noteActivity), kept apart from taskActivity */
  const busySeen = new Map();
  const activitySince = (threadId) => {
    const runId = liveById.get(threadId)?.latestRunId;
    const a = taskActivity.get(threadId);
    const b = busySeen.get(threadId);
    const times = [a?.runId === runId ? a.atMs : undefined, b?.runId === runId ? b.atMs : undefined].filter(Number.isFinite);
    return times.length ? Math.max(...times) : undefined;
  };
  const heldSince = (threadId) => {
    const a = taskActivity.get(threadId);
    return a && a.runId === liveById.get(threadId)?.latestRunId ? a.seenMs : undefined;
  };
  /** Activity seen outside the pending work's list (its processes still busy, holds-jobs.js stallWaits): the stall window starts over now. */
  const noteActivity = (threadId) => {
    const runId = liveById.get(threadId)?.latestRunId;
    if (runId) busySeen.set(threadId, { runId, atMs: nowMs() });
  };
  const noteTaskActivity = (thread) => {
    const sig = ctx
      .pendingOf(thread)
      .filter((w) => w?.awaited)
      .map((w) => String(w.id ?? ""))
      .sort()
      .join("|");
    const prev = taskActivity.get(thread.id);
    // First sight of this held run: the run's own end time counts (also after a restart).
    if (!prev || prev.runId !== thread.latestRunId) {
      // When the hold was first seen is kept in the state file: for a thread without timestamps it is
      // all the window counts from, and a restart must not start it over. So is whether it held a
      // completion (and when that run ended): one the thread moved on from is listed in the next wake.
      const saved = state.holdSeen[thread.id];
      if (saved?.runId !== thread.latestRunId) foldSaved(thread.id, thread);
      // A saved time in the future (the clock went back) is not usable: start over from now.
      const seenMs = saved?.runId === thread.latestRunId && Number.isFinite(saved.at) && saved.at <= nowMs() ? saved.at : nowMs();
      const completed = thread.status === "completed";
      if (saved?.at !== seenMs || saved?.runId !== thread.latestRunId || Boolean(saved?.completed) !== completed) {
        const released = saved?.runId === thread.latestRunId && saved.released;
        state.holdSeen[thread.id] = {
          runId: thread.latestRunId,
          at: seenMs,
          ...(completed ? { completed: true, endedAt: thread.latestRunCompletedAt ?? null } : {}),
          ...(released ? { released: true } : {}),
        };
        schedulePersist();
      }
      taskActivity.set(thread.id, { runId: thread.latestRunId, sig, atMs: undefined, seenMs });
    }
    else if (prev.sig !== sig) taskActivity.set(thread.id, { ...prev, sig, atMs: nowMs() });
  };

  /**
   * A completion held before (kept in `holdSeen`, so also one held before a restart) that the thread has moved on
   * from: its own wake never comes, so the next one lists it (`foldedEnds`), unless its hold was let go on that run
   * (`released`: a watch's cap let it go out as usual) or it was recorded meanwhile. Adding an end twice is
   * harmless (folds.js keeps one per key).
   */
  function foldSaved(threadId, live) {
    const saved = state.holdSeen[threadId];
    if (!saved?.completed || saved.released || !saved.runId || !live || live.deletedAt || isShellThreadSettled(live) || live.latestRunId === saved.runId) return;
    if (isCommandCapOnly(ctx.holding(live)) && userSupersededCommandCapHold(live, saved.endedAt ?? saved.at)) return;
    const key = `completed:${saved.runId}`;
    if (state.threads[threadId]?.key === key) return;
    ctx.folds.add(threadId, { key, status: "completed", at: saved.endedAt ?? null });
  }

  /** The hold ends at the monitor cap (watches or leftover servers alone on a finished turn), not at the stall window. */
  const capsAt = (live, holding) => holdsForMonitorCap(holding) && live?.status !== "queued";

  function dropFold(threadId, key) {
    const list = state.foldedEnds?.[threadId];
    if (!list?.length) return;
    const left = list.filter((e) => e.key !== key);
    if (left.length === list.length) return;
    if (left.length) state.foldedEnds[threadId] = left;
    else delete state.foldedEnds[threadId];
    schedulePersist();
  }

  /** A capped command hold the user superseded with a follow-up: send the held completion, do not fold it. */
  function flushSupersededCompletion(threadId, was, live) {
    const key = `completed:${was.runId}`;
    dropFold(threadId, key);
    if (state.threads[threadId]?.key === key && state.threads[threadId]?.outcome === "delegated-pending") {
      delete state.threads[threadId];
      schedulePersist();
    }
    ctx.snapshot.reviveEnd(threadId, was.runId);
  }

  function supersededCommandCap(live, was) {
    if (!was?.completed || !live || live.deletedAt || live.latestRunId === was.runId) return false;
    return isCommandCapOnly(ctx.holding(live)) && userSupersededCommandCapHold(live, was.at);
  }

  /** Log (once per run) a run whose wake waits for pending work, and its release. */
  function logHolds(tracked) {
    for (const { bot, threadId } of tracked) {
      const live = liveById.get(threadId);
      const holding = live && !live.deletedAt && !isShellThreadSettled(live) ? ctx.holding(live) : [];
      const held = isHeldForPendingWork(live, holding) ? live.latestRunId : null;
      const was = heldForTask.get(threadId);
      if (held && was?.runId !== held) {
        // A held completion the thread moved on from (a run now queued behind the work, or one stopped before it
        // started): its own wake never comes, the next one lists it.
        if (was?.completed) {
          if (supersededCommandCap(live, was)) flushSupersededCompletion(threadId, was, live);
          else ctx.folds.add(threadId, { key: `completed:${was.runId}`, status: "completed", at: was.at });
        }
        heldForTask.set(threadId, { runId: held, at: live.latestRunCompletedAt ?? null, completed: live.status === "completed" });
        const kinds = [...new Set(holding.map((w) => w.kind))].sort();
        const capped = capsAt(live, holding);
        log("hold-pending-work", { bot, threadId, runId: held, status: live.status ?? null, kinds, ...(capped ? { capMin: Math.round(ctx.monitorHoldMs / 60_000) } : { stallMin: Math.round(ctx.stallMs / 60_000) }) });
      } else if (!held && was) {
        heldForTask.delete(threadId);
        // Still listed on the same run, the thread neither settled nor deleted: a watch's cap let it go.
        const capped = Boolean(live) && !live.deletedAt && !isShellThreadSettled(live) && live.latestRunId === was.runId && isHeldForPendingWork(live, awaitedWork(ctx.pendingOf(live)));
        log("release-pending-work", { bot, threadId, runId: was.runId, status: live?.status ?? null, ...(capped ? { capped: true } : {}) });
        // The work's end started the next turn: the held completion never goes out, and that turn's wake lists it.
        if (was.completed && live && !live.deletedAt && live.latestRunId !== was.runId) {
          if (supersededCommandCap(live, was)) flushSupersededCompletion(threadId, was, live);
          else ctx.folds.add(threadId, { key: `completed:${was.runId}`, status: "completed", at: was.at });
        }
      }
      if (held) scheduleStallCheck(threadId, live);
      else {
        stallTimers.delete(threadId);
        // Kept while the same run still lists the work (a watch past its cap): a restart then counts the cap from
        // when the hold was first seen, not from now.
        const saved = state.holdSeen[threadId];
        const stillListed = Boolean(live) && saved?.runId === live.latestRunId && isHeldForPendingWork(live, awaitedWork(ctx.pendingOf(live)));
        if (live && saved && !stillListed) {
          foldSaved(threadId, live);
          delete state.holdSeen[threadId];
          schedulePersist();
        } else if (stillListed && !saved.released) {
          // Let go on this run: its end goes out as usual, so it is never folded into a later wake.
          saved.released = true;
          schedulePersist();
        }
      }
    }
  }

  /** Look again right when a held completion's stall window (or, for watches alone, their cap) ends (the poll is the fallback). */
  function scheduleStallCheck(threadId, live) {
    const options = { activitySinceMs: activitySince(threadId), heldSinceMs: heldSince(threadId), waitUntilMs: ctx.waits.until(live) };
    const capped = capsAt(live, ctx.holding(live));
    const deadline = capped ? monitorCapSinceMs(live, options, nowMs()) + ctx.monitorHoldMs : stallSinceMs(live, options, nowMs()) + ctx.stallMs;
    if (!(deadline > nowMs()) || stallTimers.get(threadId) === deadline) return;
    stallTimers.set(threadId, deadline);
    // Capped: a longer delay would overflow setTimeout's 32-bit limit and fire at once.
    deps.later?.(Math.min(deadline - nowMs() + 50, MAX_TIMER_MS), () => {
      if (stallTimers.get(threadId) === deadline) stallTimers.delete(threadId);
      ctx.evaluate();
    });
  }

  /** Drop what is kept for threads that are gone (see pruneThreadCaches). */
  function prune(gone) {
    for (const map of [heldSeen, taskActivity, busySeen]) for (const id of [...map.keys()]) if (gone(id)) map.delete(id);
  }

  return { heldSeen, markHeld, noteTaskActivity, noteActivity, activitySince, heldSince, logHolds, prune };
}
