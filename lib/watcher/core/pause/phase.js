import { deriveNotifyState } from "../../../wake/derive.js";
import { isShellThreadSettled } from "../../../shell-thread.js";
import { APPROVAL_STATUS, PAUSED_STATUS, QUESTION_STATUS } from "../../../wake/statuses.js";
import { isBusy, isLimitStopped } from "../../../wake/run-status.js";
import {
  ARMED,
  BLOCKER_GONE_MS,
  blockersKnown,
  COMPACT_WAIT_MS,
  lowUsage,
  PAUSE_CHECK_MS,
  pauseOn,
  pauseRecovered,
  pauseReleased,
  RESUME_MARGIN_MS,
  thresholdLowered,
  usageRecovered,
} from "../../../usage/pause/policy.js";

/**
 * The low-usage pause's phase decisions (armed → asked → compacting → paused → resumed, or dropped), as pure
 * functions: what one look at a thread decides, never doing it. The controller (controller.js plan) gathers the
 * inputs, applies the decision (the pause's fields, persist, logs, timers, the wake it hands out) and starts the
 * step it names (actions.js). The phases themselves are described at the top of controller.js.
 */

/** Two reset times this close are the same reset, read twice (see the controller's reschedule). */
export const RESET_SAME_MS = 60_000;
/** An armed pause's run that could be asked is looked at again this soon when the look asked nothing. */
const ARMED_RETRY_MS = 5_000;
/** How long to wait for a started pause turn to appear in the thread before releasing its hold / dropping. */
export const START_LAND_MS = 60_000;

/** The run the pause is for still runs (a follow-up queued behind it included): the shell shows it active, or latest and busy. */
export const askedRunGoing = (live, runId) => Boolean(live) && (live.activeRunId === runId || (live.latestRunId === runId && isBusy(live)));

/**
 * What the watcher knows of the thread beyond its snapshot, for nextPausePhase. Each is a value (the controller reads
 * the costlier ones only when a decision needs them).
 * @typedef {object} PauseFacts
 * @property {object} track the thread's launch record (`model`, `instanceId` fall back to it)
 * @property {object|null} pickConfig the resolved pick config (lib/usage/pick-config.js), or null
 * @property {boolean} takeover the user has the thread (its takeover entry is held)
 * @property {boolean} snoozed T3 shows the thread snoozed
 * @property {boolean} heldForWork its wake is held for pending work (the turn isn't over)
 * @property {boolean} [backgroundWork] active background work (subagent, task, command, progress monitor) holds the idle thread
 * @property {boolean} heldByUser the user may be stepping in (plan's isHeldByUser)
 * @property {boolean} inFlight a usage look, a send or a lookup is in flight for it
 * @property {boolean} ready no back-off after a send that was held back
 * @property {object} [record] the thread's wake record (`state.threads[threadId]`)
 * @property {string} [pauseAsked] the run the pause was last asked for
 * @property {string} [notSteerable] the run that can't take the ask
 * @property {number} [lastCheck] the last usage look (ms)
 * @property {string} [armedLooked] the run (and state) an armed pause last looked at while it was there to ask
 * @property {boolean} [due] set (true or false) only for a paused pause's look with its usage read: the look is the one
 *   at `resumeAt`
 */

/**
 * The next step for one thread's pause. `p`: the pause (null: none yet); `live`: the thread as the snapshot shows it;
 * `thresholds`: the thread's `{ session, weekly }` as they are now (policy.js resolvePauseThresholds); `now`: ms.
 *
 * Without `facts.due` (`usage` is then left out): one pass of plan(). Returns `{ next, … }`, `next` being the phase the pause is in
 * after it (`null`: none, `"drop"`: it ends, with `reason`), and what to do:
 * - `check`: look at the usage now (actions.js checkUsage); `look` (armed): the run to remember as looked at.
 * - `hold`: the thread's usual wake waits for the pause wake. `wake`: hand out the pause wake.
 * - `ask` / `compact`: send the ask / the compaction. `scheduleAt`: look again then (ms).
 * - `ended` (asked → compacting): the asked run's `{ runId, at }` (`at` null: now). `fields` (compacting → paused: set on the
 *   pause, then `pause-ready` is logged) with `then`, the paused pass that follows in the same look.
 * - `woken`: the pause wake is recorded. `awaited`: the compaction that outlasted the cap ended (`lastRunId`,
 *   `compacted`, `covers`, and `recordCovers` for the wake record). `pendingRecord`: the compaction's end (that key)
 *   stands in the record for itself. `lookAt`: `{ due }`, read the usage, then decide with it.
 *
 * With `facts.due` (true or false: the look is the one at `resumeAt` or not): what a paused pause's look decides with
 * `usage`, its read (null or undefined: the read failed). Returns `{ thresholds?, blockersMissing?: "set" | "clear", blockerGone?, reschedule?, resume? }`,
 * applied in that order: the pause's thresholds as they are now, the note of a holding window missing from the reads,
 * the log that one is taken as gone (the time it went missing), then a reschedule to `reschedule`'s reset (low usage,
 * as lowUsage returns it) and, when that changed nothing, a resume with `resume` as its reason.
 * @param {PauseFacts} facts
 */
export function nextPausePhase(p, live, usage, thresholds, now, facts) {
  if (typeof facts.due === "boolean") return afterRead(p, live, usage, thresholds, now, facts);
  const gone = live.deletedAt ? "deleted" : live.archivedAt ? "archived" : isShellThreadSettled(live) ? "settled" : null;
  if (!p) return unpaused(live, thresholds, now, facts, gone);
  // The user has the thread: do nothing more.
  if (facts.takeover) return drop("takeover");
  if (gone) return drop(gone);
  // Snoozed: the thread is on hold, so the watcher neither compacts nor resumes it (whoever picks it up sends into it).
  // Ended here, like a takeover, so nothing of it is left to go out after unsnooze.
  if (facts.snoozed) return drop("snoozed");
  // Armed (usage under a threshold, no running turn to ask): nothing is held, sent or resumed for it.
  if (p.phase === ARMED) return facts.inFlight ? { next: ARMED } : armedPass(p, live, thresholds, now, facts);
  if (facts.inFlight) {
    const startHold =
      p.phase === "asked" &&
      Boolean(p.startTurn) &&
      p.asked === "start" &&
      !p.pauseRunId &&
      !live.pendingRuntimeRequest?.id &&
      !(now - Date.parse(p.askedAt ?? "") >= START_LAND_MS);
    return { next: p.phase, hold: p.phase !== "asked" || startHold };
  }
  if (p.phase === "asked") return askedPass(p, live, thresholds, now, facts);
  if (p.phase === "compacting") return compactingPass(p, live, now, facts);
  if (p.phase === "paused") return pausedPass(p, live, now, facts);
  return { next: p.phase };
}

const drop = (reason, extra = {}) => ({ next: "drop", reason, ...extra });

/**
 * No pause yet. A running turn, or one that ended but whose wake is held for pending work (a subagent still going):
 * usage under a threshold records a pause (or starts a pause turn when active background work holds an idle thread).
 */
function unpaused(live, thresholds, now, facts, gone) {
  const none = { next: null };
  if (!pauseOn(thresholds) || gone || facts.inFlight) return none;
  const busy = isBusy(live);
  if ((!busy && !facts.heldForWork) || live.pendingRuntimeRequest?.id || facts.heldByUser) return none;
  if (busy && (facts.pauseAsked === live.latestRunId || facts.notSteerable === live.latestRunId)) return none;
  if (!busy && facts.backgroundWork && facts.pauseAsked === live.latestRunId) return none;
  return now >= (facts.lastCheck ?? -Infinity) + PAUSE_CHECK_MS ? { ...none, check: true } : none;
}

/**
 * One look at an armed pause (see arm in actions.js): the run that starts (or an idle completed thread with active
 * background work still running) is asked at once (checkUsage turns the pause into an ordinary one, or ends it when
 * usage is back above the thresholds); meanwhile usage is looked at every PAUSE_CHECK_MS, which ends the pause once it
 * is back above them. No threshold that tripped it on any more: the pause ends (nothing was sent, so nothing is resumed).
 */
function armedPass(p, live, thresholds, now, facts) {
  if (pauseReleased(p, thresholds, { config: facts.pickConfig })) return drop("off");
  const runId = live.latestRunId ?? null;
  const current = isBusy(live) && (live.activeRunId ?? runId) === runId;
  const idleBg = !isBusy(live) && live.status === "completed" && Boolean(facts.backgroundWork);
  const blocked = Boolean(live.pendingRuntimeRequest?.id) || facts.heldByUser;
  if (current) {
    // A run that is never to be asked (asked already, or one the provider can't steer): the pause has nothing to wait
    // for. The user having the thread, or a question waiting, is left alone: the run is asked once that is over.
    if (facts.pauseAsked === runId) return drop("already-asked");
    if (facts.notSteerable === runId) return drop("cannot-steer");
  } else if (idleBg && facts.pauseAsked === runId) {
    return drop("already-asked");
  }
  if ((current || idleBg) && blocked) return { next: ARMED };
  const askable = current || idleBg;
  // A run (or idle thread with background work) to ask, not looked at yet: now, not after the usual wait; and again
  // soon when that look asked nothing (a usage read that failed, say).
  const look = `${runId}|${live.status}|${live.activeRunId ?? ""}${idleBg ? "|bg" : ""}`;
  const last = facts.lastCheck ?? -Infinity;
  const fresh = askable && (facts.armedLooked !== look || now >= last + ARMED_RETRY_MS);
  return { next: ARMED, ...(askable ? { look } : {}), check: fresh || now >= last + PAUSE_CHECK_MS };
}

/** The ask went (or is to go) into the running turn, or starts one on an idle thread with background work: wait for it to end, then compact. */
function askedPass(p, live, thresholds, now, facts) {
  const pending = Boolean(live.pendingRuntimeRequest?.id);
  if (p.startTurn) return askedStartPass(p, live, thresholds, now, facts, pending);
  // A later run is the latest and the asked one no longer runs: the asked run ended behind it (a follow-up, or the ask
  // itself started as a turn of its own after the run had ended). That end is its own: it goes out as usual (folded
  // into the later run's wake when the agent moved past it), and nothing more is sent.
  if (!askedRunGoing(live, p.runId) && live.latestRunId !== p.runId) return drop("moved-on");
  const ended = !isBusy(live) && !pending && !facts.heldForWork;
  if (!ended) {
    // Not sent yet, and no threshold that tripped it is on any more (`pause-at --no-pause`, say): nothing is asked,
    // compacted or resumed. Once the ask went out the pause goes on, and resumes at once with the off text.
    if (!p.asked && pauseReleased(p, thresholds, { config: facts.pickConfig })) return drop("off");
    // Not sent yet (a failed attempt, or a restart before it went out): again, with the same ids. Never while a
    // question or approval waits: the message would answer it.
    return { next: "asked", ask: !p.asked && !pending && facts.ready && !(Date.parse(p.retryAt ?? "") > now) };
  }
  if (live.status !== "completed") return drop(`ended-${live.status}`);
  // The run ended without the ask in it (still to send, held for a question, or a pause kept from an older version
  // that queued it): it finished on its own. Its completed wake goes out as usual; nothing is compacted.
  if (p.asked !== "steer") return drop("ended-on-its-own");
  return { next: "compacting", hold: true, ended: { runId: live.latestRunId, at: live.latestRunCompletedAt ?? null }, compact: true };
}

/**
 * An ask that starts a turn on an idle thread with active background work (`p.startTurn`): wait to send while the
 * thread stays idle on `p.runId` with background work; once attempted or sent (`p.asked === "start"`), verify the
 * started run in the projection by `p.messageId` (`resolveStart`) before adopting `p.pauseRunId`, with a bounded
 * landing window (`START_LAND_MS`), then wait for that turn to end and compact.
 */
function askedStartPass(p, live, thresholds, now, facts, pending) {
  if (!p.asked) {
    if (p.askExhaustedAt) {
      const exhaustedAt = Date.parse(p.askExhaustedAt);
      const timedOut = Number.isFinite(exhaustedAt) && now - exhaustedAt >= START_LAND_MS;
      const deadline = !timedOut && Number.isFinite(exhaustedAt) ? { scheduleAt: exhaustedAt + START_LAND_MS } : {};
      return { next: "asked", hold: false, resolveStart: facts.ready, ...deadline };
    }
    const attempted = (p.attempts ?? 0) > 0;
    if (isBusy(live) || live.latestRunId !== p.runId) return attempted ? { next: "asked", resolveStart: facts.ready } : drop("moved-on");
    if (live.status !== "completed") return drop(`ended-${live.status}`);
    if (!facts.backgroundWork) return attempted ? { next: "asked", resolveStart: facts.ready } : drop("ended-on-its-own");
    if (pauseReleased(p, thresholds, { config: facts.pickConfig })) return attempted ? { next: "asked", resolveStart: facts.ready ? { off: true } : false } : drop("off");
    return { next: "asked", ask: !pending && facts.ready && !(Date.parse(p.retryAt ?? "") > now) };
  }
  if (p.asked !== "start") return drop("ended-on-its-own");
  const askedAt = Date.parse(p.askedAt ?? "");
  const timedOut = Number.isFinite(askedAt) && now - askedAt >= START_LAND_MS;
  const deadline = !timedOut && Number.isFinite(askedAt) ? { scheduleAt: askedAt + START_LAND_MS } : {};
  if (!p.pauseRunId) {
    if (live.latestRunId !== p.runId) return { next: "asked", hold: !pending && facts.ready && !timedOut, resolveStart: facts.ready, ...deadline };
    if (timedOut) return { next: "asked", hold: false, resolveStart: facts.ready };
    if (!facts.backgroundWork) return { next: "asked", hold: !pending, resolveStart: facts.ready, ...deadline };
    return { next: "asked", hold: !pending, ask: false, ...deadline };
  }
  // Adopted from projection before the shell snapshot caught up past p.runId: keep waiting (bounded by START_LAND_MS from adoption).
  if (live.latestRunId === p.runId) {
    const adoptedAt = Date.parse(p.adoptedAt ?? p.askedAt ?? "");
    const adoptTimedOut = Number.isFinite(adoptedAt) && now - adoptedAt >= START_LAND_MS;
    if (adoptTimedOut) return drop("start-timeout");
    return { next: "asked", hold: !pending, ask: false, ...(Number.isFinite(adoptedAt) ? { scheduleAt: adoptedAt + START_LAND_MS } : {}) };
  }
  if (!askedRunGoing(live, p.pauseRunId) && live.latestRunId !== p.pauseRunId) return drop("moved-on");
  const ended = !isBusy(live) && !pending && !facts.heldForWork;
  if (!ended) return { next: "asked", ask: false };
  if (live.status !== "completed") return drop(`ended-${live.status}`);
  return { next: "compacting", hold: true, ended: { runId: live.latestRunId, at: live.latestRunCompletedAt ?? null }, compact: true };
}

/** The compaction is asked for, then waited for (up to COMPACT_WAIT_MS); its end makes the pause `paused`. */
function compactingPass(p, live, now, facts) {
  // A question or approval that comes up meanwhile is not held: it wakes the bot as usual.
  const hold = !live.pendingRuntimeRequest?.id;
  if (!p.compactRequestedAt) return { next: "compacting", hold, compact: facts.ready };
  const requested = Date.parse(p.compactRequestedAt);
  const timedOut = now - requested >= COMPACT_WAIT_MS;
  const compactEnded = !isBusy(live) && live.latestRunId !== p.endedRunId;
  if (!p.compactError && !compactEnded && !timedOut) return { next: "compacting", hold, scheduleAt: requested + COMPACT_WAIT_MS };
  // The compaction itself hit the usage limit: that is a `limit` stop, woken as such (the planner sends it once the
  // hold is gone); T3's own recovery (armed by default, see `auto-resume`) resumes it.
  if (compactEnded && isLimitStopped(live)) return drop("compaction-hit-limit", { hold: false });
  const wakeKey = `${PAUSED_STATUS}:${p.endedRunId}`;
  const fields = { compacted: p.compactError ? false : compactEnded ? live.status === "completed" : "unknown", phase: "paused", wakeKey };
  if (!p.compactError && !compactEnded && isBusy(live)) {
    // Still compacting at the cap: woken now, and the compaction's end is waited for before the resume.
    Object.assign(fields, { awaitRunId: live.latestRunId, lastRunId: null });
  } else {
    fields.lastRunId = live.latestRunId;
    // The compaction's completed end: the pause wake stands for it. Anything else (a failure) wakes as usual.
    const end = deriveNotifyState(live, now, { ignoreHold: true });
    if (end?.status === "completed" && end.key !== wakeKey) fields.covers = end.key;
  }
  const reset = Date.parse(p.resetAt ?? "");
  fields.resumeAt = Number.isFinite(reset) ? new Date(reset + RESUME_MARGIN_MS).toISOString() : null;
  return { next: "paused", hold, fields, then: pausedPass({ ...p, ...fields }, live, now, facts) };
}

/**
 * Paused: its wake goes out, then it waits for the reset (or for usage back above the thresholds) to resume, and ends
 * once anything else happens in the thread.
 */
function pausedPass(p, live, now, facts) {
  const d = { next: "paused" };
  // Woken once its wake is recorded (whatever is recorded after it, e.g. a failed compaction's end).
  if (!p.woken && facts.record?.key === p.wakeKey) d.woken = true;
  if (!p.woken && !d.woken) {
    // A question or approval goes out first, as usual; the pause wake follows once it is answered.
    if (live.pendingRuntimeRequest?.id) return d;
    return { ...d, hold: true, wake: true };
  }
  let q = p;
  let rec = facts.record;
  if (p.awaitRunId) {
    // The compaction that outlasted the cap: wait for it, then go on from its end.
    // Still that run (a question or approval in it included: it wakes the bot as usual).
    if (live.latestRunId === p.awaitRunId && isBusy(live)) return d;
    if (live.latestRunId === p.awaitRunId) {
      if (isLimitStopped(live)) return { ...d, ...drop("compaction-hit-limit") };
      d.awaited = awaitedEnd(p, live, now, rec);
      q = { ...p, awaitRunId: undefined, lastRunId: p.awaitRunId, covers: d.awaited.covers ?? p.covers };
      if (d.awaited.recordCovers) rec = { ...rec, covers: d.awaited.recordCovers };
    }
  }
  // The compaction's end stands for itself in the record while the thread is still at it: a question or approval
  // wake recorded over it (its delivery may land after the end) would otherwise let it wake the bot.
  if (
    q.covers &&
    !q.awaitRunId &&
    rec?.key !== q.covers &&
    rec?.covers !== q.covers &&
    (rec?.status === QUESTION_STATUS || rec?.status === APPROVAL_STATUS) &&
    deriveNotifyState(live, now, { ignoreHold: true })?.key === q.covers
  ) {
    d.pendingRecord = q.covers;
  }
  if (isBusy(live) || live.latestRunId !== q.lastRunId || Boolean(live.pendingRuntimeRequest?.id)) return { ...d, ...drop("moved-on") };
  // Usage is looked at again before every resume. At `resumeAt`: once, then it resumes unless a window is under its
  // threshold now (one that went low meanwhile, a weekly one during a 5-hour pause, say), when it waits for that
  // window's reset instead (an unreadable usage resumes, as before). Until the reset (not in the minute after it, when a
  // window past its reset no longer counts but the provider may not have turned it over yet): every PAUSE_CHECK_MS,
  // resuming early once every window that tripped the pause is known and back at or above its threshold (a threshold
  // lowered since, or with no reset known) and none is under its own, and following the low windows' reset when it
  // moves (with no reset time known, that is the only way it resumes).
  const resumeAt = Date.parse(q.resumeAt ?? "");
  const reset = Date.parse(q.resetAt ?? "");
  const due = Number.isFinite(resumeAt) && now >= resumeAt;
  if (Number.isFinite(resumeAt) && !due) d.scheduleAt = resumeAt;
  const beforeReset = !Number.isFinite(reset) || now < reset;
  if (due ? facts.ready : beforeReset && now >= (facts.lastCheck ?? -Infinity) + PAUSE_CHECK_MS) d.lookAt = { due };
  return d;
}

/** The compaction that outlasted the cap ended (not at the usage limit): what its end makes of the pause. */
function awaitedEnd(p, live, now, rec) {
  const awaited = { lastRunId: p.awaitRunId, compacted: live.status === "completed" };
  const end = deriveNotifyState(live, now, { ignoreHold: true });
  if (end?.status === "completed") {
    // A question or approval in the compaction may have woken the bot after the pause wake: the compaction's end is
    // still the pause's (it wakes nobody). Only while the pause wake is still the thread's record does it stand for
    // this end there too.
    awaited.covers = end.key;
    if (rec?.key === p.wakeKey && !rec.covers) awaited.recordCovers = end.key;
  }
  return awaited;
}

/** A paused pause's look, with the usage it read (see nextPausePhase). */
function afterRead(p, live, usage, thresholds, now, facts) {
  const { session, weekly } = thresholds;
  const th = { session, weekly };
  const d = {};
  // The thread's thresholds as they are now: changed since (`pause-at`, `send --pause-at`, the bot's or the
  // dispatcher's), or a pause kept from before the split, whose old single threshold is the thread's 5-hour one.
  if (p.thresholds?.session !== session || p.thresholds?.weekly !== weekly) d.thresholds = th;
  const model = p.model ?? live?.modelSelection?.model ?? facts.track?.model ?? null;
  const instanceId = p.instanceId ?? live?.providerInstanceId ?? live?.modelSelection?.instanceId ?? facts.track?.instanceId ?? null;
  const opts = { instanceId, model, config: facts.pickConfig };
  const low = lowUsage(usage, th, opts);
  if (facts.due) return { ...d, reschedule: low, resume: "reset" };
  // Before a known reset, only a threshold lowered since the pause (thresholdLowered) brings the resume forward: at once
  // (below) or to a sooner reset (further down). Every early resume says usage is back above the threshold, the reset
  // unknown included: nothing says the limit reset.
  const reset = Date.parse(p.resetAt ?? "");
  const lowered = !Number.isFinite(reset) || thresholdLowered(p, th, opts);
  if (pauseRecovered(usage, p, th, opts)) {
    if (pauseReleased(p, th, opts)) return { ...d, resume: "off" };
    if (lowered) return { ...d, resume: "recovered" };
  }
  // With no reset time known, a window that held it and has dropped out of every read (the rest recovered) for
  // BLOCKER_GONE_MS is taken as gone: nothing else would ever resume the thread.
  if (usageRecovered(usage, th, opts) && !blockersKnown(usage, p, th, opts)) {
    if (!p.blockersMissingSince) d.blockersMissing = "set";
    else if (!Number.isFinite(reset) && now - Date.parse(p.blockersMissingSince) >= BLOCKER_GONE_MS) {
      return { ...d, blockerGone: p.blockersMissingSince, resume: "recovered" };
    }
  } else if (p.blockersMissingSince) d.blockersMissing = "clear";
  // Sooner (or a time where none was known) only on a read that shows every window still holding the pause (one that
  // leaves the weekly window out, after a weekly pause, would otherwise bring the resume forward to a 5-hour reset with
  // nothing known of the weekly one), and only for a threshold lowered since: a weekly window that climbed back over an
  // unchanged one by itself must not hand the pause to a sooner 5-hour reset. Later is always taken: it only waits
  // longer.
  if (low && (laterReset(p, low) || (lowered && blockersKnown(usage, p, th, opts)))) d.reschedule = low;
  return d;
}

/** `low`'s reset is later than the one the pause waits for (unknown counts as latest; a known one is never later). */
function laterReset(p, low) {
  const now = Date.parse(p.resetAt ?? "");
  const next = Date.parse(low.resetAt ?? "");
  return Number.isFinite(now) && (!Number.isFinite(next) || next >= now + RESET_SAME_MS);
}
