import { APPROVAL_STATUS, STALLED_STATUS } from "../../wake/statuses.js";
import { TERMINAL_RUN_STATUSES } from "../../wake/run-status.js";
import { isShellThreadSettled } from "../../shell-thread.js";
import { recordCovers } from "./planning.js";
import { runOfKey, statusOfKey } from "./runs.js";
import { staleReason } from "./stale.js";

/**
 * The settle window of the bot's wake policy (lib/wake/policy.js): a run end (or `stalled`) goes out only once
 * the thread has stayed in it for `settleSeconds`, counted from the run's end (from when this watcher first saw
 * it when that time is unknown or ahead of the clock), so a restart waits out only what is left. An end the
 * thread moves past meanwhile (the agent carried on by itself: a delegated task's result, a background
 * command or a pull-request update starting the next run) is not sent: it is folded into the next wake
 * (`foldedEnds`). A settle is not moving on: an end whose thread T3 settles meanwhile (its PR merged in the last turn)
 * goes out at once as the thread's final wake (finals.js). Questions, `limit`, final and unwoken wakes never wait.
 * An approval waits the bot's `approvalPoolSeconds` instead (counted from the request), so other approvals the thread
 * asks for meanwhile go out in the same wake (wake-blocks.js withApproval lists every one still pending); answered or
 * gone before then, it is dropped (the thread's next state is planned as usual).
 * Under the bot's `settleAfterWork` (lib/wake/policy.js), a `completed` that was held for pending work (a delegated
 * task, a background command: holds-tasks.js) waits out the window again from when that hold let go (it was first
 * planned then), not from the run's end, which is long past by then: the work's result usually starts the next turn
 * within seconds, and that turn's end is the wake (log: `hold-settle` with `afterWork: true`).
 * A wake stays here until it is recorded (sent, or decided otherwise), so one whose delivery failed is tried
 * again even once only a queued follow-up shows, and it is kept in the state file (`settling`), so a restart
 * doesn't lose it either.
 * @param {object} ctx the core's shared context
 */
export function createSettle(ctx) {
  const { liveById, state, nowMs, schedulePersist } = ctx;
  /** threadId -> { bot, key, status, at, firstMs, item }: a planned wake waiting out its settle window, or due and not yet recorded */
  const pending = new Map();
  for (const [threadId, saved] of Object.entries(state.settling ?? {})) {
    const firstMs = Date.parse(saved?.firstAt ?? "");
    if (!saved?.key || !saved.item?.payload) continue;
    pending.set(threadId, { bot: saved.bot, key: saved.key, status: saved.status, at: saved.at ?? null, firstMs: Number.isFinite(firstMs) ? Math.min(firstMs, nowMs()) : nowMs(), item: saved.item });
  }
  /** Keep `pending` in the state file (`settling`), written with the next gathered write. */
  function save() {
    const out = {};
    for (const [threadId, p] of pending) out[threadId] = { bot: p.bot, key: p.key, status: p.status, at: p.at ?? null, firstAt: new Date(p.firstMs).toISOString(), item: p.item };
    if (JSON.stringify(out) === JSON.stringify(state.settling ?? {})) return;
    if (Object.keys(out).length) state.settling = out;
    else delete state.settling;
    schedulePersist();
  }
  /** threadId -> settle deadline (ms) a re-check is scheduled for */
  const timers = new Map();

  const settles = (item) => {
    const status = item.payload?.status;
    return !item.final && !item.unwoken && (status === STALLED_STATUS || status === APPROVAL_STATUS || TERMINAL_RUN_STATUSES.has(status));
  };

  /** The window `status` waits out for `bot`: an approval's gather window, else the settle window (ms). */
  const windowMs = (bot, status) => {
    const policy = ctx.wakePolicyFor(bot);
    return status === APPROVAL_STATUS ? policy.approvalPoolMs : policy.settleMs;
  };

  /**
   * When an end (or approval) that came at `at` (ISO) and was first seen at `firstMs` may go out for `bot`; null when
   * the bot has no such window. `threadId` and `key`: a `completed` seen held for pending work counts from `firstMs`
   * (when its hold let go) under the bot's `settleAfterWork`.
   */
  function dueMs(bot, at, firstMs, status, threadId, key) {
    const settleMs = windowMs(bot, status);
    if (!(settleMs > 0)) return null;
    const end = Date.parse(at ?? "");
    const from = Number.isFinite(end) && end <= nowMs() ? end : firstMs;
    return (afterWork(bot, threadId, key) ? Math.max(from, firstMs) : from) + settleMs;
  }

  /** `key` is a `completed` the thread held for pending work, and the bot settles again after such work (settleAfterWork). */
  const afterWork = (bot, threadId, key) =>
    Boolean(key) && statusOfKey(key) === "completed" && ctx.wakePolicyFor(bot)?.settleAfterWork === true && Boolean(ctx.tasks?.heldSeen.get(threadId)?.has(key));

  /** Look again when `threadId`'s settle window ends (the poll is the fallback). */
  const recheckAt = (threadId, due) => ctx.scheduleAt(timers, threadId, due);

  /** Planned sends: those due now. The rest wait (logged once, re-checked when due). */
  function filter(send) {
    const out = [];
    for (const item of send) {
      // Stale already (the bot's own stop ended this run: stale.js): to delivery at once, which drops it. Waiting would let
      // a next run fold it into its wake, when the run it is about is no longer the thread's latest to tell.
      if (item.supersededCommandCap || !settles(item) || staleReason(item, liveById.get(item.threadId), ctx.botMarks?.get(item.threadId))) {
        out.push(item);
        continue;
      }
      let p = pending.get(item.threadId);
      if (p?.key !== item.key) {
        p = { bot: item.bot, key: item.key, status: item.payload.status, at: item.payload.at, firstMs: nowMs(), item };
        pending.set(item.threadId, p);
        save();
      }
      const due = dueMs(item.bot, p.at, p.firstMs, p.status, item.threadId, p.key);
      // Due: sent, and kept until recorded (see reconcile).
      if (due === null || nowMs() >= due) {
        out.push(item);
        continue;
      }
      const again = afterWork(item.bot, item.threadId, p.key);
      ctx.delivery.logSkip("hold-settle", { bot: item.bot, threadId: item.threadId, status: item.payload.status, settleSec: Math.round(windowMs(item.bot, p.status) / 1000), ...(again ? { afterWork: true } : {}) });
      recheckAt(item.threadId, due);
    }
    return out;
  }

  /**
   * Before planning: a wake recorded meanwhile (sent, paused, a duplicate…) is done. One whose state the thread
   * has left while held for pending work (that hold decides it now) is dropped. A follow-up only queued, not started, is
   * not the thread moving on (it may yet be cancelled unstarted, and the planner no longer plans the end
   * behind it): the wake keeps waiting and is returned once due, to be sent as planned; unless it is queued behind
   * work the thread waits on, which holds the thread (that end is then folded, as below). Settled with the wake's run
   * still its latest: the wake leaves here and its end goes out as the thread's final wake. Otherwise the thread
   * moved on: a run end is folded into the next wake (log: `skip-moved-on`), a stall dropped.
   * A wake for a thread no longer tracked is dropped.
   * @param {{ threadId: string }[]} tracked
   * @returns {object[]} waiting wakes now due that only a queued follow-up stands in front of
   */
  function reconcile(tracked) {
    const due = [];
    const trackedIds = new Set(tracked.map((t) => t.threadId));
    for (const [threadId, p] of [...pending]) {
      if (!trackedIds.has(threadId)) {
        pending.delete(threadId);
        save();
        continue;
      }
      const live = liveById.get(threadId);
      const recorded = recordCovers(state.threads[threadId], p.key);
      // Settled (T3 settles a thread when its PR merges): not the thread moving on, and it waits here no more (a settled
      // thread's wake is its final wake). This run still its latest: its end goes out now as that final wake (finals.js).
      // A later run (one queued or started before the settle): this end rides in that final wake (folded, below).
      if (live && !recorded && isShellThreadSettled(live) && !live.deletedAt) {
        pending.delete(threadId);
        save();
        // An approval of a settled thread is no end: nothing is owed for it.
        if (p.status === APPROVAL_STATUS) continue;
        if (live.latestRunId === runOfKey(p.key)) ctx.finals.watch(p.bot, threadId, live, "settled-while-held");
        else {
          if (p.status !== STALLED_STATUS) ctx.folds.add(threadId, { key: p.key, status: p.status, at: p.at });
          ctx.finals.noteSettle(p.bot, threadId, live);
        }
        continue;
      }
      if (live && !recorded && ctx.derive(live)?.key === p.key) continue;
      // Queued behind work the thread waits on: held like the thread (below, folded into the next wake).
      if (live && !recorded && onlyQueuedAfter(live, p.key) && !ctx.isHeld(live)) {
        const at = dueMs(p.bot, p.at, p.firstMs, p.status, threadId, p.key);
        if (at === null || nowMs() >= at) due.push(p.item);
        else recheckAt(threadId, at);
        continue;
      }
      pending.delete(threadId);
      save();
      if (!live || recorded || p.status === STALLED_STATUS) continue;
      // An approval answered (or gone) while it waited: nothing to send; the thread's next state is planned as usual.
      if (p.status === APPROVAL_STATUS) {
        ctx.delivery.logSkip("skip-request-gone", { bot: p.bot, threadId, status: p.status, settling: true });
        continue;
      }
      if (ctx.isHeld(live) && live.latestRunId === runOfKey(p.key)) continue;
      ctx.delivery.logSkip("skip-moved-on", { bot: p.bot, threadId, status: p.status, now: live.status ?? null, settling: true });
      ctx.folds.add(threadId, { key: p.key, status: p.status, at: p.at });
    }
    return due;
  }

  /** The thread's latest run is a follow-up after the run `key` is about, queued and not started, with nothing running. */
  const onlyQueuedAfter = (live, key) =>
    live.status === "queued" && live.activeRunId == null && !live.latestRunStartedAt && live.latestRunId !== runOfKey(key) && TERMINAL_RUN_STATUSES.has(statusOfKey(key));

  /** Drop what is kept for threads that are gone (see pruneThreadCaches). */
  function prune(gone) {
    for (const map of [pending, timers]) for (const id of [...map.keys()]) if (gone(id)) map.delete(id);
    save();
  }

  /**
   * When `threadId`'s end waiting here goes out (ms), and its key; null when none waits (or it is recorded already:
   * held, folded or sent, and only left until the next reconcile).
   */
  function waiting(threadId) {
    const p = pending.get(threadId);
    if (!p || recordCovers(state.threads[threadId], p.key)) return null;
    return { key: p.key, dueMs: dueMs(p.bot, p.at, p.firstMs, p.status, threadId, p.key) ?? nowMs() };
  }

  return { dueMs, recheckAt, filter, reconcile, waiting, prune };
}
