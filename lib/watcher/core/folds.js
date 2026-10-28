import { isShellThreadSettled } from "./planning.js";
import { FOLDED_PER_THREAD_MAX } from "./constants.js";
import { runOfKey } from "./runs.js";

/**
 * Run ends that woke nobody on their own (the thread moved on before they went out, a queued follow-up was
 * cancelled before it started, a completion held for a delegated task or background jobs gave way to the next
 * turn): listed in the thread's next wake as `foldedEnds` ([{ status, runId, at, unstarted? }], oldest first),
 * so the bot still sees every end without a wake for each. Kept in the state file (`foldedEnds`) until a wake
 * carrying them is delivered, at most FOLDED_PER_THREAD_MAX per thread (oldest dropped first).
 * @param {object} ctx the core's shared context
 */
export function createFolds(ctx) {
  const { state, liveById, schedulePersist } = ctx;
  state.foldedEnds ??= {};

  /** Note a run end (`key` is its `<status>:<runId>`) as folded into the thread's next wake. */
  function add(threadId, { key, status, at, unstarted }) {
    const runId = runOfKey(key);
    if (!threadId || !runId) return;
    const list = (state.foldedEnds[threadId] ?? []).filter((e) => e.key !== key);
    const entry = { key, status, runId, at: at ?? null, ...(unstarted ? { unstarted: true } : {}) };
    // In the order the runs ended (one with no end time last): ends are often folded in another order.
    const end = Date.parse(entry.at ?? "");
    const i = Number.isFinite(end) ? list.findIndex((e) => !(Date.parse(e.at ?? "") <= end)) : -1;
    list.splice(i < 0 ? list.length : i, 0, entry);
    state.foldedEnds[threadId] = list.slice(-FOLDED_PER_THREAD_MAX);
    schedulePersist();
  }

  /** The folded ends a wake about `key` carries (not its own end), as payload entries; empty when none. */
  function forWake(threadId, key) {
    return (state.foldedEnds[threadId] ?? []).filter((e) => e.key !== key);
  }

  /** The wake about `key` carrying `sent` (forWake's entries) was delivered: they are told, and so is its own end. */
  function clear(threadId, sent, key) {
    const list = state.foldedEnds[threadId];
    if (!list) return;
    const told = new Set([key, ...(sent ?? []).map((e) => e.key)]);
    if (!list.some((e) => told.has(e.key))) return;
    const left = list.filter((e) => !told.has(e.key));
    if (left.length) state.foldedEnds[threadId] = left;
    else delete state.foldedEnds[threadId];
    schedulePersist();
  }

  /** Drop the lists of threads that are gone or settled (they get no further wake to carry them). */
  function prune(gone) {
    for (const id of Object.keys(state.foldedEnds)) {
      if (gone(id) || isShellThreadSettled(liveById.get(id))) {
        delete state.foldedEnds[id];
        schedulePersist();
      }
    }
  }

  return { add, forWake, clear, prune };
}

/** `foldedEnds` as a payload carries them: the stored entries without their key. */
export const foldedEndsField = (entries) => entries.map(({ key: _key, ...e }) => e);
