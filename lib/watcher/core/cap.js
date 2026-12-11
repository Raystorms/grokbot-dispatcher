import { TERMINAL_RUN_STATUSES } from "../../wake/run-status.js";
import { KINDS, RETIRED_STATUSES } from "../../wake/kinds/index.js";
import { isShellThreadSettled } from "../../shell-thread.js";
import { runEndStatus, runOfKey } from "./runs.js";
import { freshApprovalPayload } from "./wake-blocks.js";
import { stillShows } from "./carried.js";

/** How long a thread's counted wakes are kept: the longest window (capWindowSeconds is at most an hour). */
const KEEP_MS = 60 * 60_000;

/** A wake held by the thread's wake cap: recorded, not sent (the outcome on its record). */
export const CAP_HELD = "cap-held";

/**
 * Statuses the cap never holds nor counts: each wake kind marked `capExempt` (lib/wake/kinds/; `auth-failing` and
 * `merge-result`, which go out outside the core's planner anyway: lib/watcher/auth-keeper.js, lib/repo/merge-queue.js),
 * and the retired statuses, listed so they stay out if one ever comes back.
 */
export const CAP_EXEMPT_STATUSES = Object.freeze(new Set([...KINDS.filter((k) => k.capExempt).map((k) => k.status), ...RETIRED_STATUSES]));

/**
 * The per-thread wake cap (the bot's wake policy, lib/wake/policy.js: `capWakes` per `capWindowSeconds`; default 3 per
 * 5 minutes under `act`, off under `all`). Every wake POSTed for a thread is counted (its own, a release, a re-send;
 * not one carried inside another thread's wake). A wake due while the thread has already sent `capWakes` within the
 * window is held (recorded `cap-held`, with the wake as it would have gone out): a newer one replaces it (a run end held
 * before is folded into the thread's next wake, `foldedEnds`), and the one held when the window has room again goes out
 * then, with `capped: { folded, maxWakes, windowSec }`, `folded` being how many held wakes it stands for besides
 * itself. One the thread moved on from (an approval answered, a run going again) is not sent: its count rides the
 * thread's next wake. A final, unwoken, overdue, looked-up (hidden) or worktree-stall wake and a release of a pool or
 * group hold are not held but wait for room (defers), as they are planned again on every pass; the CAP_EXEMPT_STATUSES
 * neither wait nor count. Kept in the state file (`wakeCap`: when each counted wake went out),
 * so a restart keeps the count.
 * @param {object} ctx the core's shared context
 */
export function createCap(ctx) {
  const { state, log, liveById, inFlight, nowMs, isoNow, schedulePersist } = ctx;
  state.wakeCap ??= {};
  /** threadId -> release deadline (ms) a re-check is scheduled for */
  const timers = new Map();
  /** threadId -> when a deferred wake (defers) is looked at again (ms): apart from `timers`, which planRelease clears */
  const deferTimers = new Map();
  /** threadIds whose held wake planRelease sent, while that delivery is in flight */
  const releasing = new Set();

  const policyOf = (bot) => {
    const p = ctx.wakePolicyFor(bot) ?? {};
    return { max: p.capWakes ?? 0, windowMs: p.capWindowMs ?? 0, windowSec: p.capWindowSeconds ?? 0 };
  };

  /** When the thread's counted wakes in the window went out (ms), oldest first; older ones are dropped. */
  function recent(threadId, windowMs) {
    const list = (state.wakeCap[threadId] ?? []).map((t) => Date.parse(t)).filter(Number.isFinite);
    const since = nowMs() - windowMs;
    return list.filter((t) => t > since && t <= nowMs() + 60_000).sort((a, b) => a - b);
  }

  /** When the thread may send its next wake (ms): now when the window has room. */
  function roomAt(bot, threadId) {
    const { max, windowMs } = policyOf(bot);
    if (!(max > 0) || !(windowMs > 0)) return nowMs();
    const sent = recent(threadId, windowMs);
    return sent.length < max ? nowMs() : sent[sent.length - max] + windowMs;
  }

  /** A wake went out for the thread (its POST was delivered): counted for the cap. */
  function note(threadId, bot, at = isoNow()) {
    if (!threadId) return;
    const { max, windowMs } = policyOf(bot);
    // Kept even with the cap off (a bot switched to `act` later starts with the true count), trimmed to an hour.
    const keepMs = Math.max(windowMs, KEEP_MS);
    const list = (state.wakeCap[threadId] ?? []).filter((t) => Date.parse(t) > nowMs() - keepMs);
    list.push(at);
    state.wakeCap[threadId] = list.slice(-Math.max(max, 1) - 20);
    schedulePersist();
  }

  /** `item` may be held by the cap at all. */
  const holdable = (item, status) =>
    !(item.final || item.unwoken || item.overdue || item.hidden || item.earlierEnd || item.worktreeStall || item.groupRelease || item.poolRelease || item.capRelease) &&
    !CAP_EXEMPT_STATUSES.has(status);

  /**
   * A wake the cap can't hold (a final, unwoken, overdue, looked-up or worktree-stall wake, a pool or group release:
   * each planned again on every pass, or kept apart from the thread's record) waits for room instead: left unsent,
   * looked at again when the window has room. Never a cap release nor a CAP_EXEMPT_STATUSES wake.
   */
  function defers(item, status) {
    if (item.capRelease || CAP_EXEMPT_STATUSES.has(status) || holdable(item, status)) return false;
    const at = roomAt(item.bot, item.threadId);
    if (!(at > nowMs())) return false;
    log("wake-cap-deferred", { bot: item.bot, threadId: item.threadId, status, until: new Date(at).toISOString() });
    ctx.scheduleAt(deferTimers, item.threadId, at);
    return true;
  }

  /** The wake `item` (as it would go out: `payload`) is to be held: the thread has used up its window. */
  function holds(item, payload) {
    if (!holdable(item, payload?.status)) return false;
    return roomAt(item.bot, item.threadId) > nowMs();
  }

  /** The distinct wakes (keys) a cap-held record stands for, its own included. */
  const keysOf = (rec) => (Array.isArray(rec?.capKeys) && rec.capKeys.length ? rec.capKeys : rec?.key ? [rec.key] : []);

  /**
   * Record `item`'s wake as held by the cap (`entry`: the record as the delivery builds it). A wake held before it is
   * folded in: counted once per distinct wake (`capKeys`: a thread going back and forth between the same approvals
   * counts each once; `capFolded`, the others), and a run end listed in the thread's next wake.
   */
  function hold(item, entry) {
    const prev = state.threads[item.threadId];
    const prevHeld = prev?.outcome === CAP_HELD && prev.key !== item.key ? prev : null;
    if (prevHeld) foldHeld(item.threadId, prevHeld);
    const keys = prev?.outcome === CAP_HELD ? keysOf(prev) : [];
    if (!keys.includes(item.key)) keys.push(item.key);
    const folded = keys.filter((k) => k !== item.key).length;
    const heldAt = prev?.outcome === CAP_HELD ? (prev.heldAt ?? entry.at) : entry.at;
    ctx.delivery.record(item.threadId, { ...entry, outcome: CAP_HELD, heldAt, capKeys: keys, capFolded: folded }, item.unstarted);
    const { max, windowSec } = policyOf(item.bot);
    log("wake-cap-held", { bot: item.bot, threadId: item.threadId, status: entry.status, folded, maxWakes: max, windowSec });
    ctx.scheduleAt(timers, item.threadId, roomAt(item.bot, item.threadId));
  }

  /** A held run end the thread no longer shows (or that a newer wake replaces) is listed in its next wake. */
  function foldHeld(threadId, rec) {
    const status = rec.payload?.status ?? rec.status;
    if (!TERMINAL_RUN_STATUSES.has(runEndStatus(status)) || !runOfKey(rec.key)) return;
    if (ctx.folds.forWake(threadId, null).some((e) => e.key === rec.key)) return;
    ctx.folds.add(threadId, { key: rec.key, status, at: rec.payload?.at ?? null });
  }

  /** How many held wakes the next wake of the thread stands for besides itself (a cap-held record it goes out over). */
  function foldedInto(threadId, key) {
    const rec = state.threads[threadId];
    if (rec?.outcome !== CAP_HELD) return 0;
    return keysOf(rec).filter((k) => k !== key).length;
  }

  /** The payload with `capped` when it goes out over a cap-held record (its own, or one it replaces). */
  function withCapped(item, payload) {
    const folded = foldedInto(item.threadId, item.key);
    if (!folded && !item.capRelease) return payload;
    const { max, windowSec } = policyOf(item.bot);
    return { ...payload, capped: { folded, maxWakes: max, windowSec } };
  }

  /**
   * Held wakes whose window has room again: sent now if the thread still shows that state (`capRelease`), else
   * left (a run end folded into the thread's next wake, which also says how many were held). `skip(threadId)`: a
   * thread something else this pass already sends a wake for (that wake goes out over the held record and says so).
   */
  function planRelease(tracked, config, skip = () => false) {
    const out = [];
    for (const id of [...releasing]) if (!inFlight.has(id)) releasing.delete(id);
    for (const { bot, threadId } of tracked) {
      const rec = state.threads[threadId];
      if (rec?.outcome !== CAP_HELD) {
        timers.delete(threadId);
        continue;
      }
      const live = liveById.get(threadId);
      if (!live || live.deletedAt || isShellThreadSettled(live)) continue;
      if (!stillShows(ctx, threadId, rec, live)) {
        foldHeld(threadId, rec);
        continue;
      }
      const at = roomAt(rec.bot ?? bot, threadId);
      if (at > nowMs()) {
        ctx.scheduleAt(timers, threadId, at);
        continue;
      }
      if (inFlight.has(threadId) || releasing.has(threadId) || skip(threadId) || !ctx.isConfigured(config, rec.bot ?? bot)) continue;
      releasing.add(threadId);
      log("wake-cap-release", { bot: rec.bot ?? bot, threadId, status: rec.payload?.status ?? rec.status, folded: rec.capFolded ?? 0 });
      out.push({
        bot: rec.bot ?? bot,
        threadId,
        key: rec.key,
        runId: runOfKey(rec.key),
        ...(rec.covers ? { covers: rec.covers } : {}),
        ...(rec.unstarted ? { unstarted: true } : {}),
        capRelease: true,
        payload: freshApprovalPayload({ ...rec.payload }),
      });
    }
    return out;
  }

  /** The thread's counted wakes are all past the longest window kept (an hour): nothing left to count. */
  const stale = (threadId) => !(state.wakeCap[threadId] ?? []).some((t) => Date.parse(t) > nowMs() - KEEP_MS);

  /** Something is held by the cap right now. */
  const holding = (threadIds) => threadIds.some((id) => state.threads[id]?.outcome === CAP_HELD);

  /** Drop what is kept for threads that are gone (see pruneThreadCaches; `wakeCap` itself is pruned there). */
  function prune(gone) {
    for (const id of [...timers.keys()]) if (gone(id)) timers.delete(id);
    for (const id of [...deferTimers.keys()]) if (gone(id)) deferTimers.delete(id);
    for (const id of [...releasing]) if (gone(id)) releasing.delete(id);
  }

  return { holds, hold, defers, note, withCapped, planRelease, holding, roomAt, stale, prune };
}
