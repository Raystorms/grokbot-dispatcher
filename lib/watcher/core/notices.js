import { isShellThreadSettled } from "../../shell-thread.js";
import { LIMIT_STATUS, PAUSED_STATUS } from "../../wake/statuses.js";
import { NOTICE_GRACE_MS } from "./constants.js";
import { runOfKey } from "./runs.js";

/**
 * Notices: wakes the bot needn't act on, folded into the thread's next wake (`foldedEnds`, folds.js) instead of
 * going out on their own, under the `act` wake policy (lib/wake/policy.js; `all` sends them as before):
 *
 * - a run that only compacted the thread (a `/compact` the bot sent; `result.compaction`): the bot asked for it;
 * - a `limit` stop T3 resumes by itself (`autoResume`, a `resumeAt` still ahead);
 * - a `paused-low-usage` wake the watcher resumes from by itself (a `resumeAt` still ahead).
 *
 * Each is recorded (`outcome: "folded"`), so nothing else sends it, and the thread's next wake lists it. A limit or
 * pause notice also keeps `wakeBy` (its `resumeAt` plus NOTICE_GRACE_MS): a thread still in that state by then
 * (the resume never came) gets the notice after all, with `resumeMissed: true`, as nothing else would wake the bot;
 * a limit stop whose resume is turned off before its reset gets it at once (with `autoResume: false`).
 * A notice the bot must act on (no auto-resume, no resume time) goes out at once, as before.
 * @param {object} ctx the core's shared context
 */
export function createNotices(ctx) {
  const { state, log, liveById, inFlight, nowMs } = ctx;
  /** threadId -> `wakeBy` (ms) a re-check is scheduled for */
  const timers = new Map();

  /**
   * Whether `item`'s wake, with `payload` as it would go out, is a notice to fold: `{ reason, notice, wakeBy? }`,
   * else null. A final, unwoken, overdue or looked-up (hidden) wake is never folded.
   */
  function foldFor(item, payload) {
    if (item.final || item.unwoken || item.overdue || item.hidden || item.worktreeStall) return null;
    if (ctx.wakePolicyFor(item.bot).wakePolicy !== "act") return null;
    const status = payload?.status;
    if (status === "completed" && payload.result?.compaction) return { reason: "compaction", notice: { compaction: true } };
    const resumeMs = Date.parse(payload?.resumeAt ?? "");
    if (!(resumeMs > nowMs())) return null;
    const wakeBy = new Date(resumeMs + NOTICE_GRACE_MS).toISOString();
    if (status === LIMIT_STATUS && payload.autoResume === true) {
      return { reason: "limit-auto-resume", wakeBy, notice: { resetAt: payload.resetAt ?? null, resumeAt: payload.resumeAt, autoResume: true } };
    }
    if (status === PAUSED_STATUS) {
      return { reason: "pause-resumes", wakeBy, notice: { resetAt: payload.resetAt ?? null, resumeAt: payload.resumeAt, compacted: payload.compacted ?? null } };
    }
    return null;
  }

  /**
   * Folded notices whose resume hasn't come `wakeBy`: the thread still shows the state the notice was recorded
   * for. Sent now as their own wake (`resumeMissed: true`); the rest are re-checked when due (the poll is the fallback).
   */
  function planOverdue(tracked, config) {
    const out = [];
    for (const { bot, threadId } of tracked) {
      const rec = state.threads[threadId];
      const due = rec?.outcome === "folded" ? Date.parse(rec.wakeBy ?? "") : NaN;
      const live = liveById.get(threadId);
      if (!Number.isFinite(due) || !rec.payload || !live || live.deletedAt || isShellThreadSettled(live)) {
        timers.delete(threadId);
        continue;
      }
      // Moved on (resumed, followed up, a question): that is the thread's next wake, which lists the notice.
      if (!stillCurrent(threadId, rec.key, rec.covers)) {
        timers.delete(threadId);
        continue;
      }
      // A limit stop whose resume was turned off before the reset (the bot's `auto-resume --off`, the user in T3):
      // nothing will resume it, so it goes out now (its `autoResume` read afresh as it is sent).
      const disarmed = !(nowMs() < due) ? false : limitResumeOff(threadId, rec);
      if (nowMs() < due && !disarmed) {
        if (!inFlight.has(threadId)) ctx.scheduleAt(timers, threadId, due);
        continue;
      }
      if (inFlight.has(threadId) || !ctx.isConfigured(config, bot)) continue;
      log("notice-overdue", { bot, threadId, status: rec.payload.status, wakeBy: rec.wakeBy, ...(disarmed ? { reason: "resume-off" } : {}) });
      out.push({
        bot,
        threadId,
        key: rec.key,
        runId: runOfKey(rec.key),
        ...(rec.covers ? { covers: rec.covers } : {}),
        overdue: true,
        payload: disarmed ? { ...rec.payload } : { ...rec.payload, resumeMissed: true },
      });
    }
    return out;
  }

  /** The thread still shows the state a folded notice was recorded for (`key`, or the end it `covers`), and nothing runs. */
  function stillCurrent(threadId, key, covers) {
    const live = liveById.get(threadId);
    if (!live || live.deletedAt || isShellThreadSettled(live)) return false;
    const now = ctx.derive(live)?.key;
    return now === key || (Boolean(covers) && now === covers);
  }

  /** A folded limit notice whose resume is now off, before its reset (after it, T3's own resume may be under way). */
  function limitResumeOff(threadId, rec) {
    if (rec.payload.status !== LIMIT_STATUS || !(nowMs() < Date.parse(rec.payload.resumeAt ?? ""))) return false;
    return ctx.limits.withLimitResume(threadId, rec.key, rec.payload).autoResume === false;
  }

  /** Drop what is kept for threads that are gone (see pruneThreadCaches). */
  function prune(gone) {
    for (const id of [...timers.keys()]) if (gone(id)) timers.delete(id);
  }

  return { foldFor, planOverdue, stillCurrent, prune };
}
