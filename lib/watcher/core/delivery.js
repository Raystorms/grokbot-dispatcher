import { findBotConfig } from "../../state/notify-config.js";
import { createGateView } from "./gates/view.js";
import { firstGate, GATES } from "./gates/index.js";
import { APPROVAL_STATUS, isBusy, JOB_RUNNING_STATUS, PAUSED_STATUS, QUESTION_STATUS, STALLED_STATUS, TERMINAL_RUN_STATUSES } from "../../wake/statuses.js";
import { wantsResult } from "../../wake/result.js";
import { BOT_WAIT_RECHECK_MS, MAX_DELIVERY_ROUNDS } from "./constants.js";
import { runEndStatus, runOfKey } from "./runs.js";
import { createWakeBlocks } from "./wake-blocks.js";
import { foldedEndsField } from "./folds.js";
import { pooledThreadIds } from "../../wake/hints.js";
import { GROUP_HELD, POOL_HELD } from "./groups.js";
import { redactSecrets } from "../../redact.js";
import { createMergeFold } from "./merge-fold.js";
import { createSend } from "./send.js";

/** A non-retryable failure: the HTTP status when there is one, else just rejected (e.g. an unknown connector). */
export const rejectedOutcome = (res) => (res.status != null ? `rejected-${res.status}` : "rejected");

export const withUsage = (payload, usage) => (usage ? { ...payload, usage } : payload);

/** `foldedEnds` entries carry their run's last message, or say it was left out (wake-blocks.js withFoldedMessages). */
const hasFoldedText = (list) => Array.isArray(list) && list.some((e) => e?.lastMessage !== undefined || e?.lastMessageOmitted !== undefined);
const withoutFoldedText = (list) => list.map((e) => {
  if (!e || typeof e !== "object") return e;
  const { lastMessage: _m, lastMessageOmitted: _o, ...rest } = e;
  return rest;
});

/**
 * Sending wakes: one delivery per thread at a time (a state reached meanwhile is queued and sent next),
 * the last checks right before each POST (the delivery gates, gates/, which this applies), and recording
 * what went out (re-sends are resends.js). A bot waiting on the thread with `--wait` gets nothing until its
 * wait ends. At most one wake per (thread, run, status) ever goes out: the wakes sent are kept in the wake
 * ledger (woken.js), so a restart or a reboot sends none of them again; only a re-send may repeat one. A dry run
 * goes through the same pipeline (deliver): only its last step, the send, logs the wake instead (send.js).
 * @param {object} ctx the core's shared context
 */
export function createDelivery(ctx) {
  const { deps, state, log, liveById, inFlight, stats, isoNow, persistNow, schedulePersist, takeoverOn } = ctx;
  const { readConfig } = deps;
  /** The pipeline's last step: the POST, or a dry run's log line in its place (send.js). */
  const send = createSend(ctx);
  /** The delivery gates (gates/index.js GATES; a test may set its own on ctx, which then run in both modes). */
  const gates = ctx.gates ?? GATES;
  const { usageFor, withResult, withApproval, withQuestion, withThreadPr, withFlags, withFoldedMessages, endedEarly, prune } = createWakeBlocks(ctx);
  /** threadId -> when a completed held for a queued follow-up (gates/queued.js) is looked at again */
  const queuedTimers = new Map();
  /** threadId -> { runId, at }: the turn nudged to carry on (nudgeEarlyEnd), until a wake for the thread is delivered */
  state.nudges ??= {};
  /** threadIds with a pending re-check while a bot waits on them */
  const waitRecheck = new Set();
  /** threadIds with a foldable (completed or final) wake currently in flight (merge-watch coordination) */
  const inFlightFoldable = new Set();
  /** threadId -> deadline (ms) for a wake deferred while a merge for its PR is in progress */
  const mergeDeferTimers = new Map();
  const recordedPrUrlsOf = (threadId) => {
    if (typeof deps.recordedPrUrls !== "function") return [];
    try {
      return deps.recordedPrUrls(threadId) ?? [];
    } catch {
      return [];
    }
  };
  const merges = createMergeFold(ctx, recordedPrUrlsOf);
  /** A pass is queued for the final wakes of threads whose wakes were skipped on a settle (deliver's afterSettleSkip). */
  let settlePassQueued = false;
  /** threadId -> the skip last logged for it, so a wake skipped on every pass is logged once */
  const skipLogged = new Map();

  /** The thread's wake went on: its next skip is logged again. */
  const resetSkipLog = (threadId) => skipLogged.delete(threadId);
  /** Log a skip once until what the thread's wake does changes (it is sent, recorded, or skipped otherwise). */
  function logSkip(event, fields) {
    const what = `${event}|${fields.status}`;
    if (skipLogged.get(fields.threadId) === what) return;
    skipLogged.set(fields.threadId, what);
    log(event, fields);
  }

  /** Whether `key` is the end of a run that never started (a queued follow-up cancelled): no finished turn of its own. */
  function endedUnstarted(threadId, key, wakeStatus) {
    const status = runEndStatus(wakeStatus);
    const live = liveById.get(threadId);
    const run = runOfKey(key);
    return Boolean(run) && status !== "completed" && TERMINAL_RUN_STATUSES.has(status) && live?.latestRunId === run && !live.latestRunStartedAt;
  }

  /**
   * `unstarted`: decided when the wake was planned (a newer run may be the latest by the time its delivery
   * records it); when not given, decided now.
   */
  function record(threadId, entry, unstarted) {
    skipLogged.delete(threadId);
    if (unstarted ?? endedUnstarted(threadId, entry?.key, entry?.status)) entry = { ...entry, unstarted: true };
    // A question or approval wake recorded over a run end the low-usage pause stands for (its delivery landed
    // after that end, maybe after the pause is gone): it stands for that end too, which so never wakes the bot.
    const prev = state.threads[threadId];
    if ((entry?.status === QUESTION_STATUS || entry?.status === APPROVAL_STATUS) && !entry.covers) {
      const covered =
        prev?.outcome === "pause-pending"
          ? prev.key
          : prev?.status === PAUSED_STATUS || prev?.status === QUESTION_STATUS || prev?.status === APPROVAL_STATUS
            ? prev.covers
            : null;
      if (covered) entry = { ...entry, covers: covered };
    }
    // Don't persist the result block; re-sends rebuild it fresh through withResult. Nor the results of the wake group
    // members or pooled ends it carried (a re-send lists them without, and its `readNeeded` says so).
    if (entry?.payload?.result !== undefined) {
      const { result: _r, ...payloadNoResult } = entry.payload;
      entry = { ...entry, payload: payloadNoResult };
    }
    if (entry?.payload?.group?.members?.some((m) => m.result !== undefined || hasFoldedText(m.foldedEnds))) {
      const members = entry.payload.group.members.map(({ result: _r, ...m }) => (hasFoldedText(m.foldedEnds) ? { ...m, foldedEnds: withoutFoldedText(m.foldedEnds) } : m));
      entry = { ...entry, payload: { ...entry.payload, group: { ...entry.payload.group, members } } };
    }
    // Nor the folded ends' messages (thread content, as the result): a re-send lists those ends without them.
    if (hasFoldedText(entry?.payload?.foldedEnds)) entry = { ...entry, payload: { ...entry.payload, foldedEnds: withoutFoldedText(entry.payload.foldedEnds) } };
    // Nor the pooled ends it carried, at all: they were told once, and a re-send is about this wake's own thread (a
    // pooled thread may be settled or the user's by then). Only their thread ids are kept (`pooledThreadIds`, outside
    // the payload a re-send reads), so an audit can see what the wake carried.
    if (entry?.payload && Object.hasOwn(entry.payload, "pooled")) {
      const ids = pooledThreadIds(entry.payload);
      const { pooled: _p, ...rest } = entry.payload;
      entry = { ...entry, payload: rest, ...(ids.length ? { pooledThreadIds: ids } : {}) };
    }
    state.threads[threadId] = entry;
    // A re-send of a wake this watcher sent: a `duplicate` of it later carries on from this count.
    ctx.woken.noteResends(threadId, entry?.key, entry?.payload?.status ?? entry?.status, entry?.resends);
    // The pause wake is decided (sent, or not for good): a pause never sends it again, whatever is recorded next.
    const pause = state.pauses?.[threadId];
    if (pause && entry?.key === pause.wakeKey) pause.woken = true;
    // A job-running wake recorded (sent, or decided): the hold's next one is a cap length later.
    const jh = state.jobHolds?.[threadId];
    if (jh && entry?.key === `${JOB_RUNNING_STATUS}:${jh.runId}#${(jh.capWakes ?? 0) + 1}`) {
      jh.capWakes = (jh.capWakes ?? 0) + 1;
      jh.lastCapAt = entry.at ?? isoNow();
    }
    persistNow();
  }

  /**
   * The thread's bot is mid `--wait` on it ("waiting"), or its wait already returned this state ("seen"). Otherwise null.
   */
  function botHasIt(item) {
    if (typeof deps.readSent !== "function") return null;
    let sent;
    try {
      sent = deps.readSent(item.threadId);
    } catch {
      return null;
    }
    const bot = String(item.bot).toLowerCase();
    if (sent?.waiting?.has(bot)) return "waiting";
    if (sent?.seen?.get(bot)?.has(item.key)) return "seen";
    return null;
  }

  function recheckAfterWait(threadId) {
    if (waitRecheck.has(threadId)) return;
    waitRecheck.add(threadId);
    deps.later?.(BOT_WAIT_RECHECK_MS, () => {
      waitRecheck.delete(threadId);
      ctx.evaluate();
    });
  }

  /**
   * A stall of a thread whose account has nothing left until a reset still ahead waits for that reset (waits.js): true,
   * left unrecorded, and its window counts from the reset. Never a final wake (the thread is settled: no wait matters).
   * Asked after the last checks before a POST (settled, absorbed, owner), so a stall that is dropped stays dropped.
   */
  function waitsForReset(item, usage) {
    // A stall the pool or group releases, or an overdue notice, passed this check when it was first to go out.
    if (item.payload.status !== STALLED_STATUS || item.final || item.poolRelease || item.groupRelease || item.overdue) return false;
    const resetMs = ctx.waits.noteAccountReset(item.threadId, usage);
    if (!Number.isFinite(resetMs)) return false;
    if (item.worktreeStall && state.worktreeStalls[item.threadId]?.runId === item.runId) {
      // Decided again once the wait is over (maintainWorktreeStalls checks the worktree afresh then).
      delete state.worktreeStalls[item.threadId];
      schedulePersist();
    }
    log("stall-waits-reset", { bot: item.bot, threadId: item.threadId, resetAt: new Date(resetMs).toISOString() });
    ctx.waits.recheck(item.threadId);
    return true;
  }

  /**
   * One wake on its way through the pipeline (see deliver). `item` carries the limit resume as of its start; `base` is
   * what every record of it starts from; `gen` is the thread's handback generation then (a handback while it is in
   * flight sets the baseline, and recording this older state over it would make the post-delivery evaluate replay what
   * the handback absorbed); `view` is what the gates read (gates/view.js), each read made when a gate asks. The later
   * steps fill in the rest: `usage`, `entry` (the bot's connector config), `folded` (the ends folded into it, told once
   * it is delivered), `carried` (the held group members and pooled ends it carries, groups.js withCarried), `claimed`
   * (the merges folded into it, merge-fold.js), `sent` (the payload recorded) and `startedAt` (when its send started).
   */
  function startWake(item) {
    item = { ...item, payload: ctx.limits.withLimitResume(item.threadId, item.key, item.payload) };
    const base = {
      bot: item.bot,
      key: item.key,
      status: item.payload.status,
      ...(item.unwoken ? { unwoken: true } : {}),
      ...(item.covers ? { covers: item.covers } : {}),
      ...(item.final ? { final: true } : {}),
    };
    const gen = ctx.stepIn.handbackGenOf(item.threadId);
    const view = createGateView(ctx, item, { gen, takeoverOn, botHasIt, recordedPrUrls: recordedPrUrlsOf });
    return { item, base, gen, view, skippedSettled: false, usage: null, entry: null, folded: [], carried: [], claimed: [], sent: item.payload, startedAt: null };
  }

  const handedBack = (w) => ctx.stepIn.handbackGenOf(w.item.threadId) !== w.gen;

  /**
   * Record what became of the wake. A run's end kept apart from a later run's record (see planHiddenEnds): marked done,
   * never recorded over it. So is a final wake about an earlier folded end (finals.js): the record stays the latest
   * run's, which the bot has; the folds it carried and `woken` decide it.
   */
  function recordWake({ item }, entry) {
    if (item.hidden) item.hidden.done = true;
    else if (!item.earlierEnd) record(item.threadId, entry, item.unstarted);
    // Decided (sent, seen in a --wait, the user's, refused…): its own folded entry is done with, so it isn't planned again.
    else ctx.folds.clear(item.threadId, [], item.key);
  }

  function recordUnlessHandedBack(w, entry) {
    if (handedBack(w)) {
      log("record-skipped-handed-back", { bot: w.item.bot, threadId: w.item.threadId, status: w.item.payload.status });
      return;
    }
    recordWake(w, entry);
  }

  /** A run end of this wake that goes out on its own no more: listed in the thread's next wake instead. */
  function foldEnd({ item }) {
    if (!item.final && TERMINAL_RUN_STATUSES.has(runEndStatus(item.payload.status))) {
      ctx.folds.add(item.threadId, { key: item.key, status: item.payload.status, at: item.payload.at });
    }
  }

  /**
   * A notice the bot needn't act on (notices.js): recorded as `folded` and listed in the thread's next wake instead of
   * going out. `payload` is the wake as it would have gone out (without the ends folded into it).
   */
  function foldNotice(w, fold, payload) {
    const { item } = w;
    log("wake-folded", { bot: item.bot, threadId: item.threadId, status: payload.status, reason: fold.reason, ...(fold.wakeBy ? { wakeBy: fold.wakeBy } : {}) });
    if (handedBack(w)) return;
    ctx.folds.add(item.threadId, { key: item.key, status: payload.status, at: payload.at, notice: fold.notice });
    ctx.woken.setRoundsFailed(item.threadId, item.key, 0);
    recordWake(w, { ...w.base, at: isoNow(), outcome: "folded", payload, ...(fold.wakeBy ? { wakeBy: fold.wakeBy } : {}) });
  }

  /**
   * A member's `completed` held for the rest of its wake group, or any wake held for the bot's wake pool (groups.js
   * `holds`): recorded `group-held` or `pool-held` with the wake as it would have gone out (its question or approval
   * block kept; its result is rebuilt when a later wake carries it), not sent.
   */
  function holdFor(w, kind, payload) {
    const { item } = w;
    if (kind === "pool") log("wake-pool-held", { bot: item.bot, threadId: item.threadId, status: payload.status });
    else log("wake-group-held", { bot: item.bot, threadId: item.threadId, status: payload.status, group: ctx.groups.groupOf(item.threadId)?.name ?? null, ...(item.final ? { settled: true } : {}) });
    if (handedBack(w)) return;
    ctx.woken.setRoundsFailed(item.threadId, item.key, 0);
    const now = isoNow();
    // A settled member's final wake held for its group (groups.js): a group member's end like the rest, no final wake.
    const { final: _f, ...held } = w.base;
    const { final: _pf, ...heldPayload } = payload;
    recordWake(w, { ...held, at: now, heldAt: now, outcome: kind === "pool" ? POOL_HELD : GROUP_HELD, payload: heldPayload });
    if (kind === "pool") ctx.groups.pooled(item.threadId, item.bot);
  }

  /** `runId` is the run a nudge (`prior`) started, or the one right after it: by run order, else within a stall window. */
  function followsNudge(prior, runId) {
    const a = ctx.runOrdinal(prior.runId);
    const b = ctx.runOrdinal(runId);
    if (a > 0 && b > 0) return b > a && b - a <= 2;
    return ctx.nowMs() - Date.parse(prior.at ?? "") <= ctx.stallMs;
  }

  /**
   * Whether this `completed` wake is about a turn that ended mid-step (wake-blocks.js endedEarly, read with its result):
   * `"nudge"` to send the thread NUDGE_MESSAGE instead (the bot's `nudgeEarlyEnd`, the first time since the bot last
   * heard from the thread), `"again"` when the turn after a nudge ended early too (woken, `nudged`), `"early"` to wake
   * the bot saying so (`earlyEnd`), null for any other wake. Only a turn's own end, the thread's latest and idle.
   */
  function earlyEndOf(it, payload) {
    if (payload.status !== "completed" || payload.awaiting || payload.unstarted) return null;
    if (it.final || it.hidden || it.earlierEnd || it.unwoken || it.poolRelease || it.groupRelease || it.capRelease) return null;
    if (!endedEarly(it.threadId, it.key)) return null;
    const live = liveById.get(it.threadId);
    if (!live || live.latestRunId !== runOfKey(it.key) || isBusy(live)) return "early";
    let prior = state.nudges[it.threadId];
    // Only the turn the nudge started (or the one after a follow-up it cancelled) ends early "again": a nudge whose
    // turn's end reached the bot some other way (carried in another wake, folded) is forgotten by a later early end.
    if (prior && prior.runId !== runOfKey(it.key) && !followsNudge(prior, runOfKey(it.key))) {
      delete state.nudges[it.threadId];
      schedulePersist();
      prior = undefined;
    }
    if (prior && prior.runId !== runOfKey(it.key)) return "again";
    return send.canNudge() && !prior && ctx.wakePolicyFor(it.bot)?.nudgeEarlyEnd === true ? "nudge" : "early";
  }

  /**
   * Send the thread NUDGE_MESSAGE (send.js): the wake is recorded `nudged` (not told: a nudge that starts nothing still
   * gets the unwoken stall) and its end folded into the thread's next wake (`nudged: true`). Resolves false when the
   * message couldn't be sent (the wake then goes out as usual, with `earlyEnd`).
   */
  function nudge(w, payload) {
    const { item } = w;
    const runId = runOfKey(item.key);
    const failed = (e) => {
      // The id stays recorded: a send that timed out may still have landed, and must never read as the user typing.
      log("nudge-failed", { bot: item.bot, threadId: item.threadId, runId, error: redactSecrets(String(e?.message ?? e)) });
      return false;
    };
    let ids;
    try {
      ids = send.nudgeIds();
    } catch (e) {
      return Promise.resolve(failed(e));
    }
    return Promise.resolve()
      .then(() => {
        if (handedBack(w)) throw new Error("the user took the thread meanwhile");
        return send.nudge({ bot: item.bot, threadId: item.threadId, runId }, ids);
      })
      .then(() => {
        const at = isoNow();
        state.nudges[item.threadId] = { runId, at };
        log("wake-nudged", { bot: item.bot, threadId: item.threadId, runId, status: payload.status });
        ctx.folds.add(item.threadId, { key: item.key, status: payload.status, at: payload.at, notice: { nudged: true } });
        ctx.woken.setRoundsFailed(item.threadId, item.key, 0);
        recordUnlessHandedBack(w, { ...w.base, at, outcome: "nudged", payload });
        return true;
      }, failed);
  }

  /** Apply what the gate that stopped this wake returned (gates/index.js says what each field means). */
  function applyGate(w, hit) {
    const { item, base } = w;
    if (hit.event) (hit.once ? logSkip : log)(hit.event, { bot: item.bot, threadId: item.threadId, status: item.payload.status, ...hit.fields });
    // Once per settle: a thread already watched (or with nothing owed) gets no extra pass.
    if (hit.noteSettle) w.skippedSettled = ctx.finals.noteSettle(item.bot, item.threadId, liveById.get(item.threadId));
    if (hit.hold?.until !== undefined) ctx.scheduleAt(queuedTimers, item.threadId, hit.hold.until);
    if (hit.hold?.botWait) recheckAfterWait(item.threadId);
    if (hit.clearFolds) ctx.folds.clear(item.threadId, ctx.folds.forWake(item.threadId, null), item.key);
    if (hit.fold) foldEnd(w);
    if (hit.outcome) {
      const { covers: _covers, ...uncovered } = base;
      recordWake(w, { ...(hit.uncovered ? uncovered : base), at: isoNow(), outcome: hit.outcome, ...(hit.reason ? { reason: hit.reason } : {}), ...hit.record });
    }
    if (hit.cover) record(item.threadId, { ...hit.cover, covers: item.key });
  }

  /**
   * Whether a delivery gate stops this wake (gates/index.js GATES, in order: the first that does is applied). Asked when
   * it is planned and again right before the send (`atSend`, with the gates kept for then): a state queued behind
   * another delivery may belong to a thread that was settled meanwhile, and more can happen while usage and the result
   * are read.
   */
  function stopped(w, atSend = false) {
    const hit = firstGate(w.item, w.view, { atSend, gates });
    if (hit) applyGate(w, hit);
    return Boolean(hit);
  }

  /**
   * After a skip on a settle that newly owes the thread its final wake: a pass plans it now (the poll would, later).
   * Not part of this delivery's promise: that pass's deliveries are its own.
   */
  function afterSettleSkip(w) {
    if (!w.skippedSettled || inFlight.has(w.item.threadId) || settlePassQueued) return;
    // One pass for every skip of this tick (several threads settled in one stream chunk).
    settlePassQueued = true;
    Promise.resolve().then(() => {
      settlePassQueued = false;
      void ctx.evaluate();
    });
  }

  /** afterFlight; the settle skip's pass only when afterFlight started none (nor another delivery) itself. */
  function afterFlightThenSettle(w) {
    const next = ctx.afterFlight(w.item.threadId, w.item.key);
    if (next === undefined) afterSettleSkip(w);
    return next;
  }

  /**
   * Send a wake: one pipeline, whether the watcher is real or a dry run (send.js is the only step that differs):
   * 1. gates: the delivery gates (gates/), the cap's deferral, a merge finishing for its PR, a pending-work stall's jobs;
   * 2. compose: usage, then the wake's blocks (jobs, and its approval, question or result);
   * 3. last checks: the gates again (`atSend`), the lock, a stall waiting for its account's reset, a resume change, an
   *    early end (nudged instead, or marked);
   * 4. fold: a notice folded into the next wake, the cap's hold, a group or pool hold; else the folded ends, the capped
   *    marker and the carried group members and pooled ends go on it (the gates again after those are read);
   * 5. send: the merges folded in (merge-fold.js), then the POST, or a dry run's log line;
   * 6. record: what the send did (recordSend).
   * In flight from step 2 to the end: a pass meanwhile queues the thread's next state behind it.
   */
  function deliver(item) {
    const w = startWake(item);
    item = w.item;
    if (stopped(w)) return Promise.resolve().then(() => afterSettleSkip(w));
    // The thread's wake cap is full and this wake can't be held (cap.js defers): it waits for room, planned again then.
    if (ctx.cap.defers(item, item.payload.status)) {
      if (item.worktreeStall) ctx.worktreeStall.putBack(item);
      return Promise.resolve();
    }
    // A merge for this thread's PR is currently finishing (or waiting while the thread just settled): wait briefly so a
    // succeeded merge folds into this completed/final wake instead of sending two wakes (lib/watcher/merge-watch.js).
    const mergeDefer = ctx.mergeWake?.defers(item, { live: liveById.get(item.threadId), prUrls: recordedPrUrlsOf(item.threadId) });
    if (mergeDefer) {
      if (item.worktreeStall) ctx.worktreeStall.putBack(item);
      if (Number.isFinite(mergeDefer.untilMs)) ctx.scheduleAt(mergeDeferTimers, item.threadId, mergeDefer.untilMs);
      return Promise.resolve();
    }
    inFlight.add(item.threadId);
    const foldable = merges.foldable(item);
    if (foldable) inFlightFoldable.add(item.threadId);
    w.entry = findBotConfig(readConfig(), item.bot);
    // A pending-work stall waits while processes in the thread's worktree still do something (holds-jobs.js
    // stallWaits): left unrecorded, its window starts over.
    const pendingStall = item.payload.status === STALLED_STATUS && !item.unwoken && !item.worktreeStall && !item.final;
    return (pendingStall ? ctx.jobs.stallWaits(item.bot, item.threadId, liveById.get(item.threadId)) : Promise.resolve(false))
      .then((waits) => (waits ? null : usageFor(item.threadId).then((usage) => compose(w, usage))))
      .catch((e) => ({ ok: false, attempts: 0, error: e?.message ?? String(e) }))
      .then((res) => recordSend(w, res))
      .finally(() => {
        inFlight.delete(item.threadId);
        inFlightFoldable.delete(item.threadId);
        ctx.groups.unhold(w.carried);
      })
      .then(() => afterFlightThenSettle(w));
  }

  /**
   * Step 2, after usage is read: the gates again (the rest of a stream chunk, e.g. completion then settle, is applied
   * between deliver() and this step), then the wake's blocks. A question or approval has no result block: the thread's
   * PR status goes on it as `pr` (wake-blocks.js withThreadPr). Resolves to the send's response, or null when not sent.
   */
  function compose(w, usage) {
    const { item } = w;
    w.usage = usage;
    if (stopped(w)) return null;
    const withJobsItem = { ...item, payload: ctx.jobs.withJobs(item) };
    const next = (payload) => lastChecks(w, payload);
    if (item.payload.status === APPROVAL_STATUS) return Promise.resolve(withApproval(withJobsItem)).then((p) => withThreadPr(item, p)).then(next);
    if (item.payload.status === QUESTION_STATUS) return Promise.resolve(withQuestion(withJobsItem)).then((p) => withThreadPr(item, p)).then(next);
    if (!wantsResult(item.payload.status)) return next(withJobsItem.payload);
    return withResult(withJobsItem).then(next);
  }

  /** Step 3: the last checks, again just before the send (more can happen while usage and the result are read). */
  function lastChecks(w, payload) {
    const { item } = w;
    // This watcher may have lost its lock while reading.
    if (stopped(w, true) || !ctx.canSend()) return null;
    if (waitsForReset(item, w.usage)) return null;
    // A change to the resume started while usage was read: left unrecorded, planned again once it is done.
    if (ctx.limits.limitChangeHolds(item.threadId, item.key, payload.status)) return null;
    // As of now: the resume may have been turned on or off while usage and the result were read.
    payload = ctx.limits.withLimitResume(item.threadId, item.key, payload);
    // A turn that ended mid-step (nudgeEarlyEnd): nudged once instead of waking the bot; again, the bot is woken.
    const early = earlyEndOf(item, payload);
    if (early === "nudge") return nudge(w, payload).then((nudged) => (nudged ? null : foldOrSend(w, { ...payload, earlyEnd: true }, true)));
    if (early === "again") {
      const prior = state.nudges[item.threadId];
      payload = { ...payload, earlyEnd: true, nudged: { at: prior.at, runId: prior.runId } };
    } else if (early === "early") payload = { ...payload, earlyEnd: true };
    return foldOrSend(w, payload, false);
  }

  /** Step 4: folds, the cap, a pool or group hold, then what the wake carries. `recheck`: the last checks again first. */
  function foldOrSend(w, payload, recheck) {
    const { item } = w;
    if (recheck && (stopped(w, true) || !ctx.canSend())) return null;
    const fold = ctx.notices.foldFor(item, payload);
    if (fold) {
      foldNotice(w, fold, payload);
      return null;
    }
    // The thread has sent its fill of wakes for the window (cap.js): held, and the latest held goes out when it ends.
    if (ctx.cap.holds(item, payload)) {
      if (!handedBack(w)) {
        ctx.woken.setRoundsFailed(item.threadId, item.key, 0);
        ctx.cap.hold(item, { ...w.base, at: isoNow(), payload });
      }
      return null;
    }
    const hold = ctx.groups.holds(item, payload);
    if (hold) {
      holdFor(w, hold, payload);
      return null;
    }
    payload = ctx.cap.withCapped(item, withFolded(w, payload));
    if (!ctx.groups.carries(item)) return sendWake(w, payload);
    // In a wake group: the other members' state, and the held ones' results, go with it; so do the bot's pool-held ends.
    return ctx.groups.withCarried(item, payload).then((g) => {
      // Held as carried until this delivery ends (deliver's finally), whatever happens now.
      w.carried = g.carried;
      if (stopped(w, true) || !ctx.canSend()) return null;
      return sendWake(w, g.payload);
    });
  }

  /** The ends folded into this wake (see folds.js), as of the send; told once it is delivered. */
  function withFolded(w, payload) {
    const { item } = w;
    // Gone stale since they were folded (the bot stopped, settled or archived the thread after them): not carried.
    ctx.folds.dropStale(item.threadId);
    w.folded = ctx.folds.forWake(item.threadId, item.key);
    return w.folded.length ? { ...payload, foldedEnds: withFoldedMessages(item.threadId, item.key, foldedEndsField(w.folded)) } : payload;
  }

  /**
   * Step 5: the send (send.js), with any succeeded merge folded in instead of a merge-result wake of its own
   * (merge-fold.js). Recorded without `usage` or any folded `merge` block: a re-send reads usage fresh and never repeats a
   * merge.
   */
  function sendWake(w, out) {
    const { item } = w;
    w.sent = out;
    const { wire, claimed } = merges.claim(item, out);
    w.claimed = claimed;
    w.startedAt = isoNow();
    skipLogged.delete(item.threadId);
    return send.wake(w.entry, withUsage(withFlags(item.threadId, wire, item.key), w.usage), claimed.length ? { atMostOnce: true, shouldStop: () => !ctx.canSend() } : undefined);
  }

  /** Step 6: record what the send did (`res`: its response, null when nothing was sent). A dry run's is told as `dry-run`. */
  function recordSend(w, res) {
    const { item, base, folded, claimed } = w;
    if (res === null) {
      merges.settle(claimed, res);
      return;
    }
    if (!res.dryRun) {
      log(res.ok ? "notified" : "notify-failed", {
        bot: item.bot,
        threadId: item.threadId,
        status: item.payload.status,
        ...(item.final ? { final: true } : {}),
        http: res.status ?? null,
        attempts: res.attempts,
        ...(res.ok ? {} : { error: res.error, permanent: Boolean(res.permanent) }),
      });
    }
    if (!res.ok && claimed.length && res?.uncertain) {
      // A folded wake lost its response (even if a later retry failed permanently): never retry the thread wake
      // without its `merge` block (which would generate a new OpenBot delivery ID or omit the merge), and record
      // the merge as uncertain (preserving `--restart-watcher`).
      ctx.woken.setRoundsFailed(item.threadId, item.key, 0);
      if (item.final) ctx.folds.clear(item.threadId, folded, item.key);
      recordUnlessHandedBack(w, { ...base, at: isoNow(), outcome: "failed" });
      merges.settle(claimed, res);
      return;
    }
    if (res.ok || res.permanent) {
      ctx.woken.setRoundsFailed(item.threadId, item.key, 0);
      // Before the record, whose write is immediate: a restart must not attach them to another wake, nor send it again.
      if (res.ok) ctx.woken.noteWoken(item.threadId, item.key, item.payload.status, w.startedAt, w.sent);
      // Counted for the thread's wake cap before the record, whose write is immediate: a restart keeps the count.
      if (res.ok) ctx.cap.note(item.threadId, item.bot, w.startedAt);
      // Told; or a final wake refused for good, which is never tried again, nor are the ends it carried.
      if (res.ok || item.final) ctx.folds.clear(item.threadId, folded, item.key);
      recordUnlessHandedBack(w, {
        ...base,
        at: isoNow(),
        outcome: res.ok ? (res.dryRun ? "dry-run" : "notified") : rejectedOutcome(res),
        ...(res.ok ? { payload: w.sent, sentAt: w.startedAt } : {}),
      });
      if (res.ok) {
        ctx.groups.released(w.carried, w.startedAt, item.threadId);
        merges.settle(claimed, res);
        // The bot has heard from the thread again: a later early end is nudged afresh.
        if (state.nudges[item.threadId]) {
          delete state.nudges[item.threadId];
          schedulePersist();
        }
        stats.notified++;
      } else merges.settle(claimed, res);
      return;
    }
    merges.settle(claimed, res);
    const rounds = ctx.woken.roundsFailed(item.threadId, item.key) + 1;
    if (rounds >= MAX_DELIVERY_ROUNDS) {
      ctx.woken.setRoundsFailed(item.threadId, item.key, 0);
      log("notify-gave-up", { bot: item.bot, threadId: item.threadId, status: item.payload.status, rounds });
      // A final wake is never tried again, nor are the ends it carried (a settled thread gets no other wake).
      if (item.final) ctx.folds.clear(item.threadId, folded, item.key);
      recordUnlessHandedBack(w, { ...base, at: isoNow(), outcome: "failed" });
    } else {
      // Left unrecorded: the next poll retries.
      ctx.woken.setRoundsFailed(item.threadId, item.key, rounds);
    }
  }

  /** Drop what is kept for threads that are gone (see pruneThreadCaches). */
  function pruneDelivery(gone, idOf) {
    for (const map of [skipLogged, queuedTimers]) for (const id of [...map.keys()]) if (gone(id)) map.delete(id);
    for (const id of Object.keys(state.nudges)) {
      if (!gone(id)) continue;
      delete state.nudges[id];
      schedulePersist();
    }
    for (const id of [...mergeDeferTimers.keys()]) if (gone(id)) mergeDeferTimers.delete(id);
    ctx.mergeWake?.prune?.(gone);
    prune(gone, idOf);
  }

  const isFoldableInFlight = (threadId) => inFlightFoldable.has(threadId);

  return { usageFor, withResult, withApproval, withThreadPr, withFlags, withFoldedMessages, record, endedUnstarted, botHasIt, deliver, logSkip, resetSkipLog, isFoldableInFlight, send, prune: pruneDelivery };
}
