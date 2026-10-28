import { STALLED_STATUS, TERMINAL_RUN_STATUSES } from "../../wake/statuses.js";
import { isHeldForDelegatedTask, recordCovers } from "./planning.js";
import { runOfKey } from "./runs.js";

/**
 * The settle window of the bot's wake policy (lib/wake/policy.js): a run end (or `stalled`) goes out only once
 * the thread has stayed in it for `settleSeconds`, counted from the run's end (from when this watcher first saw
 * it when that time is unknown or ahead of the clock), so a restart waits out only what is left. An end the
 * thread moves past meanwhile (the agent carried on by itself: a delegated task's result, a background
 * command or a pull-request update starting the next run) is not sent: it is folded into the next wake
 * (`foldedEnds`). Questions, approvals, `limit`, final and unwoken wakes never wait.
 * @param {object} ctx the core's shared context
 */
export function createSettle(ctx) {
  const { liveById, state, nowMs } = ctx;
  /** threadId -> { bot, key, status, at, firstMs, item }: a planned wake waiting out its settle window */
  const pending = new Map();
  /** threadId -> settle deadline (ms) a re-check is scheduled for */
  const timers = new Map();

  const settles = (item) => {
    const status = item.payload?.status;
    return !item.final && !item.unwoken && (status === STALLED_STATUS || TERMINAL_RUN_STATUSES.has(status));
  };

  /**
   * When an end that came at `at` (ISO) and was first seen at `firstMs` may go out for `bot`; null when the bot
   * has no settle window.
   */
  function dueMs(bot, at, firstMs) {
    const { settleMs } = ctx.wakePolicyFor(bot);
    if (!(settleMs > 0)) return null;
    const end = Date.parse(at ?? "");
    return (Number.isFinite(end) && end <= nowMs() ? end : firstMs) + settleMs;
  }

  /** Look again when `threadId`'s settle window ends (the poll is the fallback). */
  const recheckAt = (threadId, due) => ctx.scheduleAt(timers, threadId, due);

  /** Planned sends: those due now. The rest wait (logged once, re-checked when due). */
  function filter(send) {
    const out = [];
    for (const item of send) {
      if (!settles(item)) {
        out.push(item);
        continue;
      }
      let p = pending.get(item.threadId);
      if (p?.key !== item.key) {
        p = { bot: item.bot, key: item.key, status: item.payload.status, at: item.payload.at, firstMs: nowMs(), item };
        pending.set(item.threadId, p);
      }
      const due = dueMs(item.bot, p.at, p.firstMs);
      if (due === null || nowMs() >= due) {
        pending.delete(item.threadId);
        out.push(item);
        continue;
      }
      ctx.delivery.logSkip("hold-settle", { bot: item.bot, threadId: item.threadId, status: item.payload.status, settleSec: Math.round(ctx.wakePolicyFor(item.bot).settleMs / 1000) });
      recheckAt(item.threadId, due);
    }
    return out;
  }

  /**
   * Before planning: a waiting wake whose state the thread has left. Recorded meanwhile (paused, a duplicate…),
   * or held for a delegated task (that hold decides it now): dropped. A follow-up only queued, not started, is
   * not the thread moving on (it may yet be cancelled unstarted, and the planner no longer plans the end
   * behind it): the wake keeps waiting and is returned once due, to be sent as planned. Otherwise the thread
   * moved on: a run end is folded into the next wake (log: `skip-moved-on`), a stall dropped.
   * @returns {object[]} waiting wakes now due that only a queued follow-up stands in front of
   */
  function reconcile() {
    const due = [];
    for (const [threadId, p] of [...pending]) {
      const live = liveById.get(threadId);
      const recorded = recordCovers(state.threads[threadId], p.key);
      if (live && !recorded && ctx.derive(live)?.key === p.key) continue;
      if (live && !recorded && onlyQueuedAfter(live, p.key)) {
        const at = dueMs(p.bot, p.at, p.firstMs);
        if (at === null || nowMs() >= at) due.push(p.item);
        else recheckAt(threadId, at);
        continue;
      }
      pending.delete(threadId);
      if (!live || recorded || p.status === STALLED_STATUS) continue;
      if (isHeldForDelegatedTask(live) && live.latestRunId === runOfKey(p.key)) continue;
      ctx.delivery.logSkip("skip-moved-on", { bot: p.bot, threadId, status: p.status, now: live.status ?? null, settling: true });
      ctx.folds.add(threadId, { key: p.key, status: p.status, at: p.at });
    }
    return due;
  }

  /** The thread's latest run is a follow-up after the run `key` is about, queued and not started, with nothing running. */
  const onlyQueuedAfter = (live, key) =>
    live.status === "queued" && live.activeRunId == null && !live.latestRunStartedAt && live.latestRunId !== runOfKey(key) && TERMINAL_RUN_STATUSES.has(key.slice(0, key.indexOf(":")));

  /** Drop what is kept for threads that are gone (see pruneThreadCaches). */
  function prune(gone) {
    for (const map of [pending, timers]) for (const id of [...map.keys()]) if (gone(id)) map.delete(id);
  }

  return { dueMs, recheckAt, filter, reconcile, prune };
}
