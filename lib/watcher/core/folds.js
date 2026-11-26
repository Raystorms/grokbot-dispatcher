import { FOLDED_PER_THREAD_MAX } from "./constants.js";
import { runOfKey } from "./runs.js";
import { staleReason } from "./stale.js";

/**
 * Run ends that woke nobody on their own (the thread moved on before they went out, a queued follow-up was
 * cancelled before it started, a completion held for pending work or background jobs gave way to the next
 * turn, and the notices notices.js folds: a compaction's end, a limit stop or a low-usage pause the thread resumes
 * from by itself): listed in the thread's next wake as `foldedEnds` ([{ status, runId, at, unstarted?, …NOTICE_FIELDS }], oldest first),
 * so the bot still sees every end without a wake for each. Kept in the state file (`foldedEnds`) until a wake
 * carrying them is delivered, at most FOLDED_PER_THREAD_MAX per thread (oldest dropped first).
 * @param {object} ctx the core's shared context
 */
/** What a folded notice keeps of its wake (notices.js), besides status, run and time. */
export const NOTICE_FIELDS = Object.freeze(["compaction", "resetAt", "resumeAt", "autoResume", "compacted", "nudged"]);

/** The NOTICE_FIELDS (and any `extra` fields) `src` has set, not null: what a fold keeps of a notice, or gives back. */
export const noticeFields = (src, extra = []) =>
  Object.fromEntries([...NOTICE_FIELDS, ...extra].filter((f) => src?.[f] !== undefined && src[f] !== null).map((f) => [f, src[f]]));

export function createFolds(ctx) {
  const { state, schedulePersist } = ctx;
  state.foldedEnds ??= {};

  /** Note a run end (`key` is its `<status>:<runId>`) as folded into the thread's next wake; `notice`: NOTICE_FIELDS to keep. */
  function add(threadId, { key, status, at, startedAt, unstarted, notice }) {
    const runId = runOfKey(key);
    if (!threadId || !runId) return;
    // Stale already (the bot stopped, settled or archived the thread after it: stale.js): no wake is to carry it.
    if (staleEnd(threadId, { key, status, at, startedAt })) return;
    const list = (state.foldedEnds[threadId] ?? []).filter((e) => e.key !== key);
    const kept = noticeFields(notice);
    const entry = { key, status, runId, at: at ?? null, ...(startedAt ? { startedAt } : {}), ...(unstarted ? { unstarted: true } : {}), ...kept };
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

  /** A folded end (`{ key, status, at }`) the thread has gone stale on, as the watcher sees it now (stale.js). */
  function staleEnd(threadId, e) {
    const item = { key: e.key, payload: { status: e.status, at: e.at }, ...(e.startedAt ? { runStartedAt: e.startedAt } : {}) };
    return staleReason(item, ctx.liveById?.get(threadId), ctx.botMarks?.get(threadId)) !== null;
  }

  /**
   * Drop the folded ends `isStale(entry)` says went stale (the bot stopped, settled or archived the thread after them:
   * stale.js), so no later wake carries them. @returns {object[]} the entries dropped
   */
  function dropStale(threadId, isStale = (e) => staleEnd(threadId, e)) {
    const list = state.foldedEnds[threadId];
    if (!list) return [];
    const left = list.filter((e) => !isStale(e));
    if (left.length === list.length) return [];
    if (left.length) state.foldedEnds[threadId] = left;
    else delete state.foldedEnds[threadId];
    schedulePersist();
    return list.filter((e) => !left.includes(e));
  }

  /**
   * Drop the lists of threads that are gone (a thread in the Settled section among them). Not of one that only shows
   * settled: while it is active its final wake carries them (finals.js), and it moves to the section only after that.
   */
  function prune(gone) {
    for (const id of Object.keys(state.foldedEnds)) {
      if (gone(id)) {
        delete state.foldedEnds[id];
        schedulePersist();
      }
    }
  }

  return { add, forWake, clear, dropStale, prune };
}

/** `foldedEnds` as a payload carries them: the stored entries without their key. */
export const foldedEndsField = (entries) => entries.map(({ key: _key, startedAt: _startedAt, ...e }) => e);

/** `foldedEnds` entries carry their run's last message, or say it was left out (wake-blocks.js withFoldedMessages). */
export const hasFoldedText = (list) => Array.isArray(list) && list.some((e) => e?.lastMessage !== undefined || e?.lastMessageOmitted !== undefined);

/** Folded ends without their messages (thread content): what a record keeps, and what a dry run logs. */
export const withoutFoldedText = (list) =>
  list.map((e) => {
    if (!e || typeof e !== "object") return e;
    const { lastMessage: _m, lastMessageOmitted: _o, ...rest } = e;
    return rest;
  });
