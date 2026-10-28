import { isHeldForDelegatedTask, isShellThreadSettled, stallSinceMs } from "./planning.js";
import { MAX_TIMER_MS } from "./constants.js";

/**
 * Completions held for a delegated task: which completions were seen held (so one planned before that is
 * never sent for a resumed thread), the task activity the stall window counts from, the hold/release log
 * lines, and a timer for when a held completion's stall window ends.
 * @param {object} ctx the core's shared context
 */
export function createTaskHolds(ctx) {
  const { deps, state, log, liveById, nowMs, schedulePersist } = ctx;
  /** threadId -> { runId, at, completed } the wake being held for a delegated task (logged once); `completed`: a run's end, not a queued run */
  const heldForTask = new Map();
  /** threadId -> completion keys (`completed:<runId>`) seen held for a delegated task (see put), newest last */
  const heldSeen = new Map();
  const markHeld = (threadId, key) => {
    const keys = heldSeen.get(threadId) ?? new Set();
    keys.delete(key);
    keys.add(key);
    while (keys.size > 20) keys.delete(keys.values().next().value);
    heldSeen.set(threadId, keys);
  };
  /** threadId -> { runId, sig, atMs }: pending delegated tasks of a held completion, and when they last changed */
  const taskActivity = new Map();
  /** threadId -> stall deadline (ms) a re-check is scheduled for */
  const stallTimers = new Map();
  const activitySince = (threadId) => {
    const a = taskActivity.get(threadId);
    return a && a.runId === liveById.get(threadId)?.latestRunId ? a.atMs : undefined;
  };
  const heldSince = (threadId) => {
    const a = taskActivity.get(threadId);
    return a && a.runId === liveById.get(threadId)?.latestRunId ? a.seenMs : undefined;
  };
  const noteTaskActivity = (thread) => {
    const sig = (thread.pendingBackgroundTasks ?? [])
      .filter((t) => t?.kind === "subagent")
      .map((t) => String(t.taskId ?? t.childThreadId ?? ""))
      .sort()
      .join("|");
    const prev = taskActivity.get(thread.id);
    // First sight of this held run: the run's own end time counts (also after a restart).
    if (!prev || prev.runId !== thread.latestRunId) {
      // When the hold was first seen is kept in the state file: for a thread without timestamps it is
      // all the window counts from, and a restart must not start it over.
      const saved = state.holdSeen[thread.id];
      // A saved time in the future (the clock went back) is not usable: start over from now.
      const seenMs = saved?.runId === thread.latestRunId && Number.isFinite(saved.at) && saved.at <= nowMs() ? saved.at : nowMs();
      if (saved?.at !== seenMs) {
        state.holdSeen[thread.id] = { runId: thread.latestRunId, at: seenMs };
        schedulePersist();
      }
      taskActivity.set(thread.id, { runId: thread.latestRunId, sig, atMs: undefined, seenMs });
    }
    else if (prev.sig !== sig) taskActivity.set(thread.id, { ...prev, sig, atMs: nowMs() });
  };

  /** Log (once per run) a completed run whose wake waits for a delegated task, and its release. */
  function logDelegatedHolds(tracked) {
    for (const { bot, threadId } of tracked) {
      const live = liveById.get(threadId);
      const held =
        live && !live.deletedAt && !isShellThreadSettled(live) && isHeldForDelegatedTask(live)
          ? live.latestRunId
          : null;
      const was = heldForTask.get(threadId);
      if (held && was?.runId !== held) {
        // A held completion the thread moved on from (a run now queued behind the task): its wake never comes.
        if (was?.completed) ctx.folds.add(threadId, { key: `completed:${was.runId}`, status: "completed", at: was.at });
        heldForTask.set(threadId, { runId: held, at: live.latestRunCompletedAt ?? null, completed: live.status === "completed" });
        log("hold-delegated-task", { bot, threadId, runId: held, stallMin: Math.round(ctx.stallMs / 60_000) });
      } else if (!held && was) {
        heldForTask.delete(threadId);
        log("release-delegated-task", { bot, threadId, runId: was.runId, status: live?.status ?? null });
        // The task's result started the next turn: the held completion never goes out, and that turn's wake lists it.
        if (was.completed && live && !live.deletedAt && live.latestRunId !== was.runId) ctx.folds.add(threadId, { key: `completed:${was.runId}`, status: "completed", at: was.at });
      }
      if (held) scheduleStallCheck(threadId, live);
      else {
        stallTimers.delete(threadId);
        if (live && state.holdSeen[threadId]) {
          delete state.holdSeen[threadId];
          schedulePersist();
        }
      }
    }
  }

  /** Look again right when a held completion's stall window ends (the poll is the fallback). */
  function scheduleStallCheck(threadId, live) {
    const since = stallSinceMs(live, { activitySinceMs: activitySince(threadId), heldSinceMs: heldSince(threadId) }, nowMs());
    const deadline = since + ctx.stallMs;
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
    for (const map of [heldSeen, taskActivity]) for (const id of [...map.keys()]) if (gone(id)) map.delete(id);
  }

  return { heldSeen, markHeld, noteTaskActivity, activitySince, heldSince, logDelegatedHolds, prune };
}
