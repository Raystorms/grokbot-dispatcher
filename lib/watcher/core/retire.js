import { isShellThreadSettled } from "./planning.js";
import { isBusy } from "../../wake/statuses.js";

/**
 * The Settled section (lib/state/settled-store.js): a tracked thread that is done is moved out of the watcher's
 * active set, and back once it isn't. Done is one rule for every backend: the thread is settled
 * (isShellThreadSettled; a CLI backend's shell thread counts an archived session as settled, and its `stop`
 * archives it). The rest of the pass sees only the active threads, so a settled one gets no wake, stall check,
 * hold, re-send or poll, and every per-thread cache and state-file entry of it is dropped (pruneThreadCaches);
 * its last recorded wake goes with it, without the payload, so it isn't woken again for that state when it
 * comes back (or when a final wake is owed for a turn that ended across a restart, until that is decided). A thread is
 * moved only once nothing is left to do for it: not busy, no delivery in flight or
 * queued, no final wake owed, no run end still being looked up, no settle window, low-usage pause or job hold
 * under way. Nothing is dropped by age. Moving every done thread is also what the first pass after an upgrade does
 * with the threads settled before (idempotent: a thread already in the section stays there).
 * @param {object} ctx the core's shared context
 */
export function createRetire(ctx) {
  const { deps, state, log, liveById, inFlight, queued, isoNow, persistNow } = ctx;
  /** { threads: threadId -> { bot, settledAt, record? } } (mutated; the lane keeps it in its own file) */
  const settled = deps.settled ?? { threads: {} };
  settled.threads ??= {};
  const persistSettled = deps.persistSettled ?? (() => {});

  // Result blocks recorded before they were left out of the state file (delivery.js record): never read again.
  let stripped = 0;
  for (const rec of Object.values(state.threads ?? {})) {
    if (rec?.payload && typeof rec.payload === "object" && Object.hasOwn(rec.payload, "result")) {
      delete rec.payload.result;
      stripped++;
    }
  }
  if (stripped) {
    log("state-results-stripped", { records: stripped });
    ctx.schedulePersist();
  }

  const isSettled = (threadId) => Object.hasOwn(settled.threads, threadId);

  /** Nothing is left for the watcher to do for this thread before it can go. */
  function movable(threadId, live) {
    return (
      !isBusy(live) &&
      !inFlight.has(threadId) &&
      !queued.has(threadId) &&
      !ctx.finals.isWatched(threadId) &&
      !ctx.snapshot.hiddenEnds.get(threadId)?.length &&
      !state.settling?.[threadId] &&
      !state.pauses?.[threadId] &&
      !state.jobHolds?.[threadId]
    );
  }

  /**
   * Move what is done into the section and what came back out of it; returns the active threads.
   * @param {{ bot: string, threadId: string }[]} tracked every tracked thread of this backend
   */
  function partition(tracked) {
    const active = [];
    let moved = 0;
    let changed = false;
    let restored = false;
    for (const t of tracked) {
      const { bot, threadId } = t;
      const live = liveById.get(threadId);
      if (isSettled(threadId)) {
        // Unknown to the backend for now (a snapshot without it): left where it is.
        if (!live) continue;
        if (live.deletedAt) {
          delete settled.threads[threadId];
          changed = true;
          continue;
        }
        // Settled, unless a turn of it ended (or still runs) across a restart: then its final wake is owed, which only
        // an active thread gets, and it comes back until that is decided.
        const finalOwed = ctx.finals.isWatched(threadId);
        if (isShellThreadSettled(live) && !finalOwed) continue;
        const { record } = settled.threads[threadId];
        delete settled.threads[threadId];
        changed = true;
        if (record && !state.threads[threadId]) {
          state.threads[threadId] = record;
          restored = true;
        }
        log(finalOwed && isShellThreadSettled(live) ? "thread-final-owed" : "thread-unsettled", { bot, threadId });
        active.push(t);
        continue;
      }
      if (live && !live.deletedAt && isShellThreadSettled(live) && movable(threadId, live)) {
        const rec = state.threads[threadId];
        const { payload: _payload, ...record } = rec && typeof rec === "object" ? rec : {};
        settled.threads[threadId] = { bot, settledAt: isoNow(), ...(rec ? { record } : {}) };
        moved++;
        changed = true;
        continue;
      }
      active.push(t);
    }
    // A record moving back is written to the state file before the section drops it, and one moving out to the section
    // before the state file drops it (pruneThreadCaches): a crash in between leaves it in one of them, never neither.
    if (restored) persistNow();
    if (changed) persistSettled();
    if (moved) log("threads-settled", { moved, settled: Object.keys(settled.threads).length });
    return active;
  }

  /** How many threads the section holds. */
  const count = () => Object.keys(settled.threads).length;

  return { partition, isSettled, count };
}
