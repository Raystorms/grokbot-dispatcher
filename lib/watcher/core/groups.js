// Over 400 lines: wake groups and the bot's wake pool hold, carry and release wakes the same way over the same per-pass
// maps and cap timers, and one wake carries both (withCarried); split, each would need the other's state.
import { groupKey } from "../../wake/group.js";
import { APPROVAL_STATUS, isBusy, JOB_RUNNING_STATUS, PAUSED_STATUS, QUESTION_STATUS, TERMINAL_RUN_STATUSES } from "../../wake/statuses.js";
import { isShellThreadSettled } from "../../shell-thread.js";
import { recordCovers } from "./planning.js";
import { wakeTitle } from "../../wake/payload.js";
import { foldedEndsField } from "./folds.js";
import { runEndStatus, runOfKey } from "./runs.js";
import { freshApprovalPayload, stoppedOnPurpose, threadFlags, threadState } from "./wake-blocks.js";
import { CAP_HELD } from "./cap.js";
import { staleReason } from "./stale.js";

/** A member's `completed` held for the rest of its group: recorded, not sent (the outcome on its record). */
export const GROUP_HELD = "group-held";
/** A held `completed` that went out inside another member's wake (its `group` block): the bot has it. */
export const GROUP_RELEASED = "group-released";
/** A wake held for the bot's wake pool (another of its threads has an end due within its pool window). */
export const POOL_HELD = "pool-held";
/** A pool-held wake that went out inside another of the bot's wakes (its `pooled` block): the bot has it. */
export const POOL_RELEASED = "pool-released";
/**
 * Recorded, not sent, with the wake still to come: held for pending work or jobs (planning.js UNDECIDED_OUTCOMES), or a
 * turn that ended early and was nudged to carry on (delivery.js).
 */
const WAKE_TO_COME = new Set(["delegated-pending", "jobs-pending", CAP_HELD, "nudged"]);

/**
 * Wake groups (lib/wake/group.js): threads a bot linked because its next step needs all of them done. A member's
 * `completed` wake is held (recorded `group-held`, not sent) while another member still works, and the next wake
 * that goes out for any member carries every held one in its `group` block (`members`, each with its `result`),
 * so the bot acts on them in one turn. Only `completed` is held: a question, an approval, a failed or stopped run,
 * a limit and every other wake go out at once, and carry the held members too. A held wake goes out by itself
 * (with the others held) once no member works any more without a wake of its own to come (it left the group,
 * settled, or was deleted), and, with `groupTimeout: true`, once it has been held for the group hold cap.
 *
 * A member is `held` (its record is `group-held` and the thread still shows that end), `told` (what it shows now is decided: its
 * wake went out, was seen in a `--wait`, or is a state with nothing to send), `working` (busy, or a state not decided yet: in its
 * settle window, held for pending work or jobs, in flight) or `left` (settled, deleted, gone from the view). Worked out from the
 * records and the live view on every look, so a restart picks it up as it was; only the cap's re-check timers are kept here.
 *
 * The bot's wake pool (its wake policy's `poolSeconds`, lib/wake/policy.js) does the same across the bot's threads
 * that are in no group, over a short window, and for every wake the core sends, not just `completed`: a run end of
 * any kind, a limit stop, a question, an approval, a stall, an idle reminder, a pause or a job-running wake that is
 * due while another of the bot's threads has an end waiting out its settle window, due within `poolSeconds`, is held
 * (recorded `pool-held`), and the next wake that goes out to that bot, for any thread, carries it in its `pooled`
 * block: the held wake whole (its question, approval, limit or job fields, as it would have gone out), its `result`
 * read afresh, and the ends folded into it, so several threads ending close together cost the bot one turn. A held
 * wake goes out by itself, carrying the bot's other held ones, once no other end is due within the window, or
 * `poolSeconds` after it was held; never later. One the thread moved on from (it started again, the question was
 * answered) is folded into that thread's next wake when it was a run end, else dropped; one deleted is dropped, and
 * one settled goes out by itself as that thread's final wake (finals.js), never inside another thread's wake. A final, unwoken, overdue, looked-up or worktree-stall wake is never held, nor an `auth-failing` or
 * `merge-result` wake (sent outside the core's planner). A thread the user has (stepped in, taken over) or snoozed is
 * out of its group and its pool: nothing of it is carried in another thread's wake, and nothing waits for it.
 *
 * Under the bot's `groupMerges` (lib/wake/policy.js), a group also waits for its merges: a member with a
 * `merge-when-green` merge not finished yet counts as working (`merging: true` on its entry), so is its own `completed`
 * held while its merge runs, and a held member that gets settled (its PR merged, by that merge or in its last turn) stays
 * held for the group (keepsSettled) instead of going out by itself as its thread's final wake. A settled member's final
 * wake that comes while the group still works is held the same way. The group's one wake then carries every member's
 * result, and folds every finished merge of its members (`merges`, lib/watcher/merge-watch.js).
 * @param {object} ctx the core's shared context
 */
export function createGroups(ctx) {
  const { state, liveById, inFlight, log, nowMs } = ctx;
  /** threadId -> { bot, group } of this pass's active threads in a group */
  let byThread = new Map();
  /** groupKey -> threadIds, this pass */
  let byGroup = new Map();
  /** threadId -> bot, of this pass's active threads in no group (one that left its group may still hold a wake) */
  let ungrouped = new Map();
  /** threadId -> cap deadline (ms) a re-check is scheduled for */
  const timers = new Map();
  /** threadIds whose held wake planRelease sent by itself, while that delivery is in flight */
  const releasing = new Set();
  /** threadIds of held members a wake in flight carries (withGroup), so a second wake in flight leaves them out */
  const carrying = new Set();
  /** threadId -> bot, of this pass's active threads (the wake pool's members are a bot's threads) */
  let botOf = new Map();
  /** threadId -> pool cap deadline (ms) a re-check is scheduled for */
  const poolTimers = new Map();

  /** Set on each pass from the active threads (lib/state/thread-store.js trackedThreads carries `group`). */
  function setTracked(tracked) {
    byThread = new Map();
    byGroup = new Map();
    ungrouped = new Map();
    botOf = new Map();
    for (const t of tracked) {
      botOf.set(t.threadId, t.bot);
      if (typeof t.group !== "string" || !t.group) {
        ungrouped.set(t.threadId, t.bot);
        continue;
      }
      const key = groupKey(t.bot, t.group);
      byThread.set(t.threadId, { bot: t.bot, group: t.group, key });
      const ids = byGroup.get(key) ?? [];
      ids.push(t.threadId);
      byGroup.set(key, ids);
    }
  }

  /** The thread's group and its other members, or null when it is in none (or alone in it). */
  function groupOf(threadId) {
    const own = byThread.get(threadId);
    if (!own) return null;
    const others = (byGroup.get(own.key) ?? []).filter((id) => id !== threadId);
    return others.length ? { name: own.group, others } : null;
  }

  /** The bot folds its groups' merges into their wakes (its wake policy's `groupMerges`). */
  const groupMergesOn = (bot) => bot !== undefined && ctx.wakePolicyFor(bot)?.groupMerges === true;

  /** The member has a queued merge not finished yet (groupMerges): its group waits for it. */
  function mergeBusy(threadId) {
    const bot = byThread.get(threadId)?.bot;
    if (!groupMergesOn(bot) || typeof ctx.mergeWake?.inProgressFor !== "function") return false;
    let prUrls = [];
    try {
      prUrls = (typeof ctx.deps?.recordedPrUrls === "function" ? ctx.deps.recordedPrUrls(threadId) : null) ?? [];
    } catch {
      prUrls = [];
    }
    try {
      return Boolean(ctx.mergeWake.inProgressFor(threadId, bot, prUrls));
    } catch {
      return false;
    }
  }

  /**
   * A settled member whose `completed` is held for its group (groupMerges): it stays held, carried by the group's wake,
   * instead of going out by itself as its final wake (finals.js leaves it alone meanwhile, retire.js keeps it active).
   */
  function keepsSettled(threadId) {
    const live = liveById.get(threadId);
    const own = byThread.get(threadId);
    if (!own || !live || live.deletedAt || !isShellThreadSettled(live) || isBusy(live) || !groupMergesOn(own.bot) || !groupOf(threadId)) return false;
    const rec = state.threads[threadId];
    if (rec?.outcome !== GROUP_HELD || runOfKey(rec.key) !== live.latestRunId) return false;
    return !ctx.wakesHeld(ctx.passTakeovers, threadId) && !staleHeld(threadId, rec, live);
  }

  function memberState(threadId) {
    const live = liveById.get(threadId);
    // Snoozed, or the user's (stepped in, taken over, as of this pass): its wakes are held until it is unsnoozed or handed
    // back, so the group doesn't wait for it, and no other member's wake carries its held end. A user message still being
    // looked at is not that yet. Settled: left, unless its held end stays for the group (keepsSettled).
    if (live && isShellThreadSettled(live) && keepsSettled(threadId)) return "held";
    if (!live || live.deletedAt || isShellThreadSettled(live) || ctx.wakesHeld(ctx.passTakeovers, threadId)) return "left";
    if (isBusy(live)) return "working";
    const rec = state.threads[threadId];
    // Its held end went stale (the bot stopped, settled or archived it since: stale.js): dropped, never carried.
    if (rec?.outcome === GROUP_HELD && staleHeld(threadId, rec, live)) return "left";
    const derived = ctx.derive(live);
    // Still showing the held end, or a follow-up cancelled before it started that the record covers.
    if (rec?.outcome === GROUP_HELD && recordCovers(rec, derived?.key)) return "held";
    // A wake on its way for it (its own, or a release): not decided until it lands.
    if (inFlight.has(threadId)) return "working";
    // Its end held for pending work (a delegated task, a watch) before the stall window: its wake is still to come.
    if (!derived) return ctx.isHeld(live) ? "working" : "told";
    return rec?.outcome !== GROUP_HELD && !WAKE_TO_COME.has(rec?.outcome) && recordCovers(rec, derived.key) ? "told" : "working";
  }

  /**
   * `item`'s wake, as it would go out (`payload`), is to hold: `"group"` for a member's `completed` while another
   * member still works (not one that awaits the bot: a plan to approve, a question asked in the reply), `"pool"` for
   * any wake of a thread in no group while another of the bot's threads has an end due within its pool window.
   * A final, unwoken, overdue, looked-up (hidden) or worktree-stall wake, and a release, are never held.
   */
  function holds(item, payload) {
    // A release of the thread's wake cap (cap.js) waited its window already: it goes out now, saying what it stands for.
    if (item.unwoken || item.overdue || item.hidden || item.worktreeStall || item.groupRelease || item.poolRelease || item.capRelease) return false;
    if (!payload?.status) return false;
    const g = groupOf(item.threadId);
    // A final wake only for a group that waits for its merges (groupMerges): the settled member is carried like the rest.
    if (item.final && (!g || item.earlierEnd || !groupMergesOn(item.bot))) return false;
    if (g) {
      if (payload.status !== "completed" || payload.unstarted || payload.awaiting) return false;
      return g.others.some((id) => memberState(id) === "working" || mergeBusy(id)) || mergeBusy(item.threadId) ? "group" : false;
    }
    // The bot's wake pool: another of its threads (in no group) has an end due within the window.
    const ms = poolMsOf(item.bot);
    return ms > 0 && poolDueBy(item.threadId, [], nowMs() + ms) !== null ? "pool" : false;
  }

  // ---- The bot's wake pool ----

  const sameBot = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
  const poolMsOf = (bot) => ctx.wakePolicyFor(bot)?.poolMs ?? 0;

  /**
   * `held` (pool-held and the thread still shows that state), `moved` (pool-held, but the thread went on), `user`
   * (the user has it), `left`, or `none`.
   */
  function poolState(threadId) {
    const live = liveById.get(threadId);
    if (!live || live.deletedAt || isShellThreadSettled(live)) return "left";
    const rec = state.threads[threadId];
    if (rec?.outcome !== POOL_HELD) return "none";
    if (staleHeld(threadId, rec, live)) return "left";
    // The user stepped in or took it over: theirs, so neither carried nor released (a handback records over it).
    // Snoozed: held the same way (the evaluate pass records it as seen, snoozedHolds).
    if (ctx.stepIn?.heldByUser(threadId) || ctx.isSnoozed?.(threadId)) return "user";
    return stillShows(threadId, rec, live) ? "held" : "moved";
  }

  /**
   * The thread still shows the state its pool-held record is about: a job-running wake while its jobs still hold the turn; a
   * question or approval while that very request still waits (its key alone: one recorded over a pause carries the pause's
   * `covers`, which an answered request's thread shows again; the thread may be mid-run meanwhile); a run end (or limit)
   * while nothing runs and the thread still shows it (its key, or the end it `covers`); a pause while it stands; any other
   * wake (a stall, which a follow-up queued behind pending work shows, an idle reminder) while its state is derived.
   */
  function stillShows(threadId, rec, live) {
    const status = rec.payload?.status ?? rec.status;
    if (status === JOB_RUNNING_STATUS) return ctx.jobs.jobHoldActive(threadId, runOfKey(rec.key));
    // A pause wake while that pause stands (lib/watcher/core/pause/controller.js): its compaction may still run past its cap,
    // when nothing is derived yet; resumed (a run going again), it is over.
    if (status === PAUSED_STATUS) {
      const p = state.pauses?.[threadId];
      return Boolean(p && p.wakeKey === rec.key && (p.awaitRunId || !isBusy(live)));
    }
    const now = ctx.derive(live)?.key;
    if (status === QUESTION_STATUS || status === APPROVAL_STATUS) return now === rec.key;
    if (TERMINAL_RUN_STATUSES.has(runEndStatus(status)) && isBusy(live)) return false;
    return recordCovers(rec, now);
  }

  /** A held record's wake went stale (stale.js): the bot stopped, settled or archived the thread since. */
  function staleHeld(threadId, rec, live) {
    return Boolean(rec?.payload) && staleReason({ key: rec.key, payload: rec.payload }, live, ctx.botMarks?.get(threadId)) !== null;
  }

  /**
   * The soonest time (ms) another of `threadId`'s bot's threads (in no group, not in `except`) has an end going out,
   * when that is by `limitMs`: one waiting out its settle window (settle.js), due by then. Null when there is none.
   */
  function poolDueBy(threadId, except, limitMs) {
    const bot = botOf.get(threadId);
    if (bot === undefined) return null;
    let soonest = null;
    for (const [id, other] of botOf) {
      // A snoozed thread's end never goes out while it is snoozed, nor one the user has (or may have) while they do
      // (poolState): nothing waits for it.
      if (id === threadId || except.includes(id) || !sameBot(bot, other) || groupOf(id) || ctx.isSnoozed?.(id) || ctx.stepIn?.heldByUser(id)) continue;
      const w = ctx.settle.waiting(id);
      if (!w || w.dueMs > limitMs) continue;
      if (soonest === null || w.dueMs < soonest) soonest = w.dueMs;
    }
    return soonest;
  }

  /** The bot's pool-held ends another wake to it may carry (not `threadId`'s own, nor one already going out). */
  function poolHeldFor(bot, threadId) {
    const out = [];
    for (const [id, other] of botOf) {
      if (id === threadId || !sameBot(bot, other) || releasing.has(id) || carrying.has(id)) continue;
      if (poolState(id) === "held") out.push(id);
    }
    return out.sort((a, b) => heldMs(a) - heldMs(b));
  }

  /** A pool-held end was just recorded for `threadId`: look again when its window closes (the poll is the fallback). */
  function pooled(threadId, bot) {
    ctx.scheduleAt(poolTimers, threadId, nowMs() + poolMsOf(bot));
  }

  /** Something is held for a pool right now (the auto-update waits for it to go out). */
  const poolHolding = () => [...botOf.keys()].some((id) => poolState(id) === "held");

  /** The wake goes out with what it carries: its group's members (withGroup) and the bot's pool-held ends. */
  const carries = (item) => Boolean(groupOf(item.threadId)) || poolHeldFor(item.bot, item.threadId).length > 0;

  /**
   * The payload with its `group` block (withGroup) and its `pooled` block: the bot's other threads' pool-held wakes,
   * each whole (pooledEntry), its result read at once. `carried` as withGroup's.
   * @returns {Promise<{ payload: object, carried: object[] }>}
   */
  async function withCarried(item, payload) {
    const g = await withGroup(item, payload);
    const ids = poolHeldFor(item.bot, item.threadId);
    if (!ids.length) return g;
    const carried = ids.map((id) => {
      carrying.add(id);
      const key = state.threads[id].key;
      return { threadId: id, key, folded: ctx.folds.forWake(id, key), kind: "pool" };
    });
    // withResult never fails, and leaves a wake that has no result block as it is (a question, an approval). A limit
    // stop's resume fields are read as of now, as for a wake sent by itself (the resume may have been turned off since).
    const built = await Promise.all(
      carried.map(({ threadId, key }) => {
        const held = state.threads[threadId]?.payload ?? { status: "completed" };
        const payload = ctx.limits?.withLimitResume ? ctx.limits.withLimitResume(threadId, key, held) : held;
        // An approval's blocks read again: the approvals pending now (freshApprovalPayload).
        if (payload.status === APPROVAL_STATUS) return ctx.delivery.withApproval({ bot: item.bot, threadId, key, payload: freshApprovalPayload(payload) });
        return ctx.delivery.withResult({ bot: item.bot, threadId, key, runId: runOfKey(key), payload });
      }),
    );
    // Looked at again once the results are read: one settled, deleted or started again meanwhile isn't carried (a
    // settled one goes out as its thread's final wake, one that went on is folded into its own next wake).
    const kept = [];
    carried.forEach((c, i) => {
      if (poolState(c.threadId) === "held" && state.threads[c.threadId]?.key === c.key) kept.push({ ...c, built: built[i] });
      else carrying.delete(c.threadId);
    });
    if (!kept.length) return g;
    const entries = kept.map((c) => pooledEntry(c));
    // An approval entry keeps the approvals it listed as read now, which are told with it (released).
    const told = ({ built: b, ...c }) => (b?.status === APPROVAL_STATUS ? { ...c, approvals: Array.isArray(b.approvals) ? b.approvals : [] } : c);
    return { payload: { ...g.payload, pooled: entries }, carried: [...g.carried, ...kept.map(told)] };
  }

  /**
   * One pooled wake as the bot gets it: the held wake as it would have gone out by itself (its status and every field
   * it had: `question`, `approval`, `resetAt`/`resumeAt`, `jobs`, `pendingTasks`, `awaiting`, …), its `result` as
   * just read, the ends folded into it, `runId` and `heldSince`. Not the fields about the wake that carries it
   * (`bot`, `usage`, its own hints: lib/wake/hints.js gives each entry its own).
   */
  function pooledEntry({ threadId, key, folded, built }) {
    const rec = state.threads[threadId];
    const held = built && typeof built === "object" ? built : (rec?.payload ?? { status: "completed" });
    const { bot: _b, usage: _u, pooled: _p, group: _g, foldedEnds: _f, readNeeded: _n, readReason: _r, next: _x, resend: _s, threadId: _t, title: _ti, ...fields } = held;
    return {
      threadId,
      title: wakeTitle(liveById.get(threadId)?.title),
      ...fields,
      status: held.status ?? "completed",
      runId: runOfKey(key),
      at: held.at ?? null,
      heldSince: rec?.heldAt ?? rec?.at ?? null,
      ...threadFlags(liveById.get(threadId)),
      ...pooledState(threadId, fields),
      ...stoppedOnPurpose(held, liveById.get(threadId), ctx.botMarks?.get(threadId), runOfKey(key)),
      ...(folded.length ? { foldedEnds: ctx.delivery.withFoldedMessages(threadId, key, foldedEndsField(folded)) } : {}),
    };
  }

  /** A pooled entry's thread state (threadState), its own `pendingTasks` kept when it has them. */
  function pooledState(threadId, fields) {
    const live = liveById.get(threadId);
    const { pendingTasks, ...rest } = threadState(live, live ? ctx.pendingOf(live) : []);
    return { ...rest, ...(pendingTasks && !Object.hasOwn(fields, "pendingTasks") ? { pendingTasks } : {}) };
  }

  /** The pool-held ends to send by themselves this pass (see planRelease). */
  function planPoolRelease(config, skip) {
    const out = [];
    const heldByBot = new Map();
    for (const id of botOf.keys()) {
      const rec = state.threads[id];
      if (rec?.outcome !== POOL_HELD) continue;
      const st = poolState(id);
      // Moved on: a run end is folded once into the thread's next wake (the record stays pool-held until that wake
      // goes out); any other wake (an answered question, a resumed pause, a stall that went on) is just dropped.
      const status = rec.payload?.status ?? rec.status;
      if (st === "moved" && TERMINAL_RUN_STATUSES.has(runEndStatus(status)) && !ctx.folds.forWake(id, null).some((e) => e.key === rec.key)) {
        ctx.folds.add(id, { key: rec.key, status, at: rec.payload?.at ?? null });
      }
      if (st !== "held" || releasing.has(id) || carrying.has(id)) continue;
      const k = String(botOf.get(id)).toLowerCase();
      heldByBot.set(k, [...(heldByBot.get(k) ?? []), id]);
    }
    for (const ids of heldByBot.values()) {
      ids.sort((a, b) => heldMs(a) - heldMs(b));
      const first = ids[0];
      const bot = botOf.get(first);
      const cap = heldMs(first) + poolMsOf(bot);
      const next = nowMs() < cap ? poolDueBy(first, ids, cap) : null;
      if (next !== null) {
        ctx.scheduleAt(poolTimers, first, cap);
        if (next > nowMs()) ctx.scheduleAt(timers, first, next);
        continue;
      }
      poolTimers.delete(first);
      if (!ctx.isConfigured(config, bot)) continue;
      if (inFlight.has(first) || skip(first)) continue;
      const rec = state.threads[first];
      releasing.add(first);
      log("wake-pool-release", { bot, threadId: first, carries: ids.length - 1, reason: nowMs() >= cap ? "timeout" : "none-due" });
      out.push({
        bot,
        threadId: first,
        key: rec.key,
        runId: runOfKey(rec.key),
        ...(rec.covers ? { covers: rec.covers } : {}),
        ...(rec.unstarted ? { unstarted: true } : {}),
        poolRelease: true,
        payload: freshApprovalPayload({ ...rec.payload }),
      });
    }
    return out;
  }

  /**
   * The payload with its `group` block when the thread is in a group: every other member (but those that left),
   * the held ones with their end and `result` (and the ends folded into them), read at once. `carried`: the held
   * members this wake tells, to mark released once it is delivered (see released), and to hand back to `unhold`
   * when its delivery ends either way. A held member another wake in flight already carries (or a release of its own)
   * is left out of this one: the bot gets each result once.
   * @returns {Promise<{ payload: object, carried: { threadId: string, key: string, folded: object[] }[] }>}
   */
  async function withGroup(item, payload) {
    const g = groupOf(item.threadId);
    if (!g) return { payload, carried: [] };
    const carried = [];
    const entries = [];
    for (const id of g.others) {
      const st = memberState(id);
      // Left the group, or held and going out in another wake right now (its own release, or another member's).
      if (st === "left" || (st === "held" && (releasing.has(id) || carrying.has(id)))) continue;
      const entry = { threadId: id, title: wakeTitle(liveById.get(id)?.title), state: st === "held" ? "carried" : st };
      if (st === "held") {
        const rec = state.threads[id];
        carrying.add(id);
        carried.push({ threadId: id, key: rec.key, folded: ctx.folds.forWake(id, rec.key) });
      }
      entries.push(entry);
    }
    // withResult never fails: a result it can't build is left out (`readNeeded` then says so).
    const built = await Promise.all(
      carried.map(({ threadId, key }) => ctx.delivery.withResult({ bot: item.bot, threadId, key, payload: state.threads[threadId]?.payload ?? { status: "completed" } })),
    );
    // Looked at again once the results are read: a member that went stale (stale.js: left), or isn't held for that
    // wake any more, isn't carried (as withCarried does for the pool).
    const kept = [];
    carried.forEach((c, i) => {
      const st = memberState(c.threadId);
      if (st === "held" && state.threads[c.threadId]?.key === c.key) {
        kept.push({ ...c, built: built[i] });
        return;
      }
      carrying.delete(c.threadId);
      const at = entries.findIndex((e) => e.threadId === c.threadId);
      if (st === "left" || st === "held") entries.splice(at, 1);
      else entries[at].state = st;
    });
    kept.forEach(({ threadId, key, folded, built: b }) => {
      const rec = state.threads[threadId];
      const held = rec?.payload ?? { status: "completed" };
      Object.assign(
        entries.find((e) => e.threadId === threadId),
        {
          status: held.status ?? "completed",
          runId: runOfKey(key),
          at: held.at ?? null,
          heldSince: rec?.heldAt ?? rec?.at ?? null,
          ...(b?.result ? { result: b.result } : {}),
          ...(folded.length ? { foldedEnds: ctx.delivery.withFoldedMessages(threadId, key, foldedEndsField(folded)) } : {}),
        },
      );
    });
    const told = kept.map(({ built: _b, ...c }) => c);
    // A member whose merge hasn't finished (groupMerges) is still to come: the group isn't complete.
    for (const e of entries) if (mergeBusy(e.threadId)) e.merging = true;
    const complete = !entries.some((m) => m.state === "working" || m.merging) && !mergeBusy(item.threadId);
    return { payload: { ...payload, group: { name: g.name, complete, members: entries } }, carried: told };
  }

  /** The wake that carried `carried` (withGroup) is no longer in flight: delivered, failed or dropped. */
  function unhold(carried) {
    for (const { threadId } of carried ?? []) carrying.delete(threadId);
  }

  /** The wake carrying `carried` (withGroup, withCarried) was delivered at `sentAt` by `viaThreadId`'s wake: they are told. */
  function released(carried, sentAt, viaThreadId) {
    for (const { threadId, key, folded, kind, approvals } of carried) {
      const pool = kind === "pool";
      const rec = state.threads[threadId];
      if (rec?.outcome !== (pool ? POOL_HELD : GROUP_HELD) || rec.key !== key) continue;
      ctx.woken.noteWoken(threadId, key, rec.payload?.status ?? "completed", sentAt, approvals ? { ...rec.payload, approvals } : rec.payload);
      ctx.folds.clear(threadId, folded, key);
      ctx.delivery.record(threadId, { ...rec, outcome: pool ? POOL_RELEASED : GROUP_RELEASED, sentAt, releasedBy: viaThreadId });
      log(pool ? "wake-pool-released" : "wake-group-released", { bot: rec.bot, threadId, via: viaThreadId });
    }
  }

  /**
   * Held wakes to send by themselves this pass: a group with a held member and no member working (one left, or
   * settled, with no wake of its own to carry it), or one held past the cap (`groupTimeout: true`). One wake per
   * group, for its longest-held member; it carries the others. A held end the thread has moved on from (it started
   * again by itself) is folded into its next wake instead. A thread taken out of its group (`group --off`) with a wake still
   * held is a group of its own: released at once (one moved to another group is a held member of that one). `skip(threadId)`: a thread something
   * else this pass already sends a wake for (that wake carries the others; this one waits).
   */
  function planRelease(config, skip = () => false) {
    const out = [];
    for (const id of [...releasing]) if (!inFlight.has(id)) releasing.delete(id);
    const alone = [...ungrouped.keys()].filter((id) => state.threads[id]?.outcome === GROUP_HELD).map((id) => [id]);
    for (const ids of [...byGroup.values(), ...alone]) {
      const states = new Map(ids.map((id) => [id, memberState(id)]));
      for (const id of ids) {
        const rec = state.threads[id];
        // Folded once: the record stays group-held until that next wake goes out.
        if (rec?.outcome === GROUP_HELD && states.get(id) !== "held" && states.get(id) !== "left" && !ctx.folds.forWake(id, null).some((e) => e.key === rec.key)) {
          ctx.folds.add(id, { key: rec.key, status: rec.payload?.status ?? "completed", at: rec.payload?.at ?? null });
        }
      }
      const held = ids.filter((id) => states.get(id) === "held").sort((a, b) => heldMs(a) - heldMs(b));
      if (!held.length) continue;
      const first = held[0];
      const working = ids.some((id) => states.get(id) === "working" || mergeBusy(id));
      const due = heldMs(first) + ctx.groupHoldMs;
      if (working && nowMs() < due) {
        ctx.scheduleAt(timers, first, due);
        continue;
      }
      timers.delete(first);
      const bot = byThread.get(first)?.bot ?? ungrouped.get(first);
      if (!ctx.isConfigured(config, bot)) continue;
      const rec = state.threads[first];
      if (inFlight.has(first) || carrying.has(first) || skip(first)) continue;
      releasing.add(first);
      log("wake-group-release", { bot, threadId: first, reason: working ? "timeout" : "none-working" });
      out.push({
        bot,
        threadId: first,
        key: rec.key,
        runId: runOfKey(rec.key),
        groupRelease: true,
        payload: { ...rec.payload, ...(working ? { groupTimeout: true } : {}) },
      });
    }
    for (const item of planPoolRelease(config, (id) => skip(id) || out.some((x) => x.threadId === id))) out.push(item);
    return out;
  }

  /** When `threadId`'s held wake was held (ms); NaN-safe: an unreadable time counts as now. */
  function heldMs(threadId) {
    const rec = state.threads[threadId];
    const t = Date.parse(rec?.heldAt ?? rec?.at ?? "");
    return Number.isFinite(t) ? t : nowMs();
  }

  /** Drop what is kept for threads that are gone (see pruneThreadCaches). */
  function prune(gone) {
    for (const map of [timers, poolTimers]) for (const id of [...map.keys()]) if (gone(id)) map.delete(id);
    for (const id of [...releasing]) if (gone(id)) releasing.delete(id);
    for (const id of [...carrying]) if (gone(id)) carrying.delete(id);
  }

  /** A wake on its way carries the thread's held end, or releases it: decided when that wake lands. */
  const inUse = (threadId) => releasing.has(threadId) || carrying.has(threadId);

  /**
   * For lib/watcher/merge-watch.js: the wake group `threadId` is in, when `bot` folds its groups' merges
   * (groupMerges): `{ name, members, waiting, holdMs }`, `waiting` while a member still works or holds a wake still to
   * go out (that wake carries the merge); null otherwise.
   */
  function mergeGroupOf(threadId, bot) {
    const own = byThread.get(threadId);
    if (!own || String(own.bot).toLowerCase() !== String(bot).toLowerCase() || !groupMergesOn(own.bot)) return null;
    const g = groupOf(threadId);
    if (!g) return null;
    const members = [threadId, ...g.others];
    const waiting = members.some((id) => {
      const st = memberState(id);
      return st === "working" || st === "held";
    });
    return { name: g.name, members, waiting, holdMs: ctx.groupHoldMs };
  }

  return { setTracked, groupOf, memberState, stillShows, holds, withGroup, withCarried, carries, pooled, poolHolding, unhold, released, planRelease, prune, inUse, keepsSettled, mergeGroupOf, groupMergesOn };
}
