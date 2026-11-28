import { buildNotifyPayload } from "../../../wake/payload.js";
import { PAUSED_STATUS } from "../../../wake/statuses.js";
import { ordinalOf as defaultRunOrdinal } from "../runs.js";
import { HELD_STATES } from "../../../state/takeover-store.js";
import { createPauseActions } from "./actions.js";
import { nextPausePhase, RESET_SAME_MS } from "./phase.js";
import { windowScope } from "../../../usage/windows.js";
import { ARMED, PAUSE_WINDOW_NAMES, resolvePauseThresholds, RESUME_MARGIN_MS } from "../../../usage/pause/policy.js";
import { NOTICE_GRACE_MS } from "../constants.js";
import { resolvePickConfig } from "../../../usage/pick-config.js";
import { createPauseScheduler } from "./schedulers.js";

/**
 * Graceful low-usage pause (per thread: `launch --pause-at <percent>` for the 5-hour window and
 * `--pause-at-weekly <percent>` for the weekly one, or a per-bot default: `notify pause-at`, or the
 * dispatcher-wide one: 10% and 2%).
 *
 * While a thread with a threshold runs (or its turn has ended but its wake is held for pending work), the watcher
 * reads the usage left on its provider instance (the same numbers as the wake's `usage` block). Once a window drops
 * below its threshold (0% left included), a turn that can't be asked now (it ended, is held, or a follow-up waits behind
 * it) gets an `armed` pause: nothing is sent for it, and the next run that starts is asked (armedPass in phase.js). Else:
 *
 * 1. `asked`: it sends the thread one short message, steered into the running turn (only when the provider
 *    can without cutting off a running tool; the backend's `events.deliveryFor`), asking it to finish the step it is
 *    on, commit or note what's left, and stop. Never queued behind the turn: a queued message starts only once the turn
 *    has ended, on a thread that has already finished. A provider that can't take it, or a turn that has ended by then,
 *    isn't asked, and the pause ends there. Only once per pause; never an interrupt or a stop. The watcher then waits,
 *    however long the turn takes. Nothing is asked while a question or approval is waiting (a message would answer it).
 * 2. `compacting`: once the turn the ask went into has ended (completed, nothing pending, no work holding
 *    it, no run after it), it compacts the thread at once, while the provider's cache is warm (`/compact`, as
 *    `compact` does on T3). A run that ends without the ask in it, or that the thread went on from (a follow-up,
 *    or the ask turned into a turn of its own because the run had just ended), ended on its own: the pause ends,
 *    nothing is compacted, and that end wakes the bot as usual.
 * 3. `paused`: once compaction ends (or after COMPACT_WAIT_MS), it wakes the bot with
 *    `paused-low-usage` and the reset time, and resumes the thread then ("Continue where you left off.")
 *    when nothing else happened in it meanwhile, and no window is under its threshold then (else it waits for that
 *    window's reset). Until the reset it looks at the usage every PAUSE_CHECK_MS: once every window that tripped it is
 *    known and back at or above its threshold and none is under its own (judged by the thread's thresholds as they are
 *    then: one lowered or turned off since, or a pause kept from before the 5-hour / weekly split that only a weekly
 *    window under the old single threshold started), it resumes at once; when the low windows reset at another time than the one it waits for, it waits for theirs instead.
 *
 * The user stepping in (takeover) drops the pause: nothing more is sent or resumed. So does the thread being settled,
 * archived or deleted, and a turn that ends other than `completed` (its own wake goes out as usual; a usage limit is a
 * `limit` wake). A bot or user following up while paused cancels the resume. Every message the watcher sends is
 * recorded in the bot's sent log first, so it is never taken for the user stepping in.
 *
 * Kept in the notify state (`pauses`), so a restart carries on where the last watcher was.
 *
 * This module plans each pass (plan) and applies what lib/watcher/core/pause/phase.js decides (nextPausePhase, pure);
 * lib/watcher/core/pause/actions.js sends, lib/watcher/core/pause/schedulers.js times the next look,
 * lib/usage/pause/policy.js holds the thresholds and checks.
 */

/**
 * The watcher's side. `deps` (from lib/watcher/core/index.js): state, persist, log, nowMs, isoNow, later, liveById,
 * usageFor(threadId), fetchProjection, messageIds(), deliveryFor(projection), sendMessage(threadId, message)
 * (the backend's `events.messageIds`, `deliveryFor` and `message`), recordSent(bot, threadId, messageId),
 * canSend, dryRun, evaluate, heldByUser(threadId), snoozed(threadId) (T3 shows it snoozed: on hold, so a pause under
 * way ends, as a takeover ends it, and nothing is sent into it), heldForWork(thread) (its wake is held for pending
 * work: the turn isn't over), reviveEnd(threadId, runId) (a run end the pause held but handed back: looked up and
 * sent as an end the thread has moved past), forgetSent(bot, threadId, messageId) (take back an id recorded for a
 * message the backend then didn't send). Off (plans nothing) without sendMessage, messageIds, deliveryFor,
 * recordSent, usageFor and fetchProjection.
 */
export function createPauseController(deps) {
  const { state, persist, log, nowMs, isoNow, liveById } = deps;
  const runOrdinal = deps.runOrdinal ?? defaultRunOrdinal;
  state.pauses ??= {};
  /** threadId -> run the pause was last asked for (never asked twice for one run) */
  state.pauseAsked ??= {};
  const on = ["sendMessage", "messageIds", "deliveryFor", "recordSent", "usageFor", "fetchProjection"].every((k) => typeof deps[k] === "function");
  /** threadId -> last usage look (ms) */
  const lastCheck = new Map();
  /** threadId -> run a dry run already logged */
  const dryLogged = new Map();
  /** threadId -> run that can't take the ask (its provider can't steer without interrupting): not looked at again */
  const notSteerable = new Map();
  /** threadId -> the run (and its state) an armed pause last looked at while it was there to ask (armedPass in phase.js), in memory only */
  const armedLooked = new Map();
  /**
   * threadId -> message id of the last ask that went into the thread, kept once its pause ends: a run that ask
   * started by itself (it reached the thread after its run had ended) is never asked again (checkUsage).
   */
  const askIds = new Map();
  const mayDispatch = () => !deps.dryRun && (deps.canSend?.() ?? true);
  /**
   * The pause is still this one, the user hasn't taken the thread, and it isn't snoozed (checked again right before
   * each send: a message sent into a snoozed thread would end its snooze).
   */
  const stillWanted = (threadId, p) => state.pauses[threadId] === p && !deps.heldByUser?.(threadId) && !deps.snoozed?.(threadId) && mayDispatch();
  const scheduler = createPauseScheduler(deps);
  const { scheduleAt, inFlight, ready, isInFlight } = scheduler;

  function drop(threadId, p, reason) {
    delete state.pauses[threadId];
    scheduler.forget(threadId);
    // An ask that went out (or was attempted) may yet start a turn of its own: that turn is never asked again (see askIds).
    if ((p.asked || (p.attempts ?? 0) > 0) && p.messageId) askIds.set(threadId, p.messageId);
    persist();
    log("pause-dropped", { bot: p.bot, threadId, phase: p.phase, reason });
  }

  /**
   * End a pause that held the paused run's wake (`compacting`) but turned out not to stand for it (see wentOn in
   * actions.js): the run's end is handed back, to go out as it would have without the pause (deps.reviveEnd looks it
   * up as a run the thread has moved past, so it is never lost behind the newer run). The run after it is looked at
   * as any run is: a follow-up can be asked; the ask's own turn never is (askIds).
   */
  function handBack(threadId, p, reason) {
    drop(threadId, p, reason);
    if (p.endedRunId) deps.reviveEnd?.(threadId, p.endedRunId);
  }

  /** `runId` is never asked again: it was asked, or is an earlier ask's own turn. */
  function markAsked(threadId, runId) {
    if (!runId) return;
    state.pauseAsked[threadId] = runId;
    persist();
  }

  const { checkUsage, ask, reconcileStart, compact, resume } = createPauseActions({
    deps, state, persist, log, nowMs, isoNow, liveById, scheduler, lastCheck, dryLogged, mayDispatch, stillWanted, drop, handBack, markAsked,
    notSteerable, askIds,
  });

  /**
   * The pause's low windows for its wake, each with its window (`5-hour` | `weekly`) and the threshold it went under. A
   * pause kept from before the split has no scope on them: it is worked out as the check would now, under its single
   * threshold.
   */
  function lowWindowsOf(p, pickConfig = null) {
    return (Array.isArray(p.windows) ? p.windows : []).filter((w) => w.current !== false).map((w) => {
      const scope = w.scope ?? windowScope(w, { instanceId: p.instanceId, model: p.model, config: pickConfig });
      return {
        window: PAUSE_WINDOW_NAMES[scope] ?? scope,
        id: w.id,
        ...(w.label ? { label: w.label } : {}),
        percentLeft: w.percentLeft,
        pauseAt: w.pauseAt ?? p.pauseAt ?? null,
        resetsAt: w.resetsAt ?? null,
      };
    });
  }

  /** The pause's own fields of its wake (also what a folded notice of it is brought up to date with). */
  function wakeFields(p, pickConfig = null) {
    const lowWindows = lowWindowsOf(p, pickConfig);
    return {
      resetAt: p.resetAt ?? null,
      resumeAt: p.resumeAt ?? null,
      pauseAt: p.pauseAt,
      pauseWindow: lowWindows[0]?.window ?? null,
      percentLeft: p.percentLeft,
      lowWindows,
      compacted: p.compacted ?? "unknown",
    };
  }

  function wakeItem(threadId, p, live, pickConfig = null) {
    const derived = { status: PAUSED_STATUS, key: p.wakeKey, at: p.endedAt ?? isoNow() };
    return {
      bot: p.bot,
      threadId,
      key: p.wakeKey,
      runId: p.endedRunId,
      ...(p.covers ? { covers: p.covers } : {}),
      payload: {
        ...buildNotifyPayload({ bot: p.bot, shellThread: live, derived, nowIso: isoNow() }),
        ...wakeFields(p, pickConfig),
      },
    };
  }

  /**
   * One pass. @returns {{ hold: Set<string>, items: object[] }} `hold`: threads whose usual wakes wait for
   * the pause wake (the turn ended and the pause took it over); `items`: pause wakes to deliver. Each thread's step is
   * decided by nextPausePhase (phase.js); plan applies it.
   */
  function plan(tracked, config, takeovers, isHeldByUser, settings) {
    const hold = new Set();
    const items = [];
    if (!on) return { hold, items };
    const pickConfig = settings ? resolvePickConfig(settings) : null;
    const trackedIds = new Set(tracked.map((t) => t.threadId));
    for (const [threadId, p] of Object.entries(state.pauses)) {
      if (!trackedIds.has(threadId)) drop(threadId, p, "untracked");
    }
    for (const threadId of Object.keys(state.pauseAsked)) if (!trackedIds.has(threadId)) delete state.pauseAsked[threadId];
    const pass = { hold, items, config, settings, pickConfig };
    for (const t of tracked) {
      const live = liveById.get(t.threadId);
      if (!live) continue;
      const p = state.pauses[t.threadId] ?? null;
      const thresholds = resolvePauseThresholds(t, config, settings);
      const facts = factsOf(t, live, takeovers, isHeldByUser, pickConfig);
      apply(t, live, p, nextPausePhase(p, live, undefined, thresholds, nowMs(), facts), thresholds, pass);
    }
    return { hold, items };
  }

  /**
   * What the watcher knows of the thread for nextPausePhase (PauseFacts in phase.js). The ones that ask other parts of
   * the watcher are read only when the decision looks at them.
   */
  function factsOf(t, live, takeovers, isHeldByUser, pickConfig) {
    const { threadId } = t;
    return {
      track: t,
      pickConfig,
      takeover: HELD_STATES.has(takeovers[threadId]?.state),
      get snoozed() {
        return Boolean(deps.snoozed?.(threadId));
      },
      get heldForWork() {
        return Boolean(deps.heldForWork?.(live));
      },
      get backgroundWork() {
        return Boolean(deps.hasBackgroundWork?.(live));
      },
      get heldByUser() {
        return Boolean(isHeldByUser(threadId));
      },
      inFlight: isInFlight(threadId),
      ready: ready(threadId),
      record: state.threads?.[threadId],
      pauseAsked: state.pauseAsked[threadId],
      notSteerable: notSteerable.get(threadId),
      lastCheck: lastCheck.get(threadId),
      armedLooked: armedLooked.get(threadId),
    };
  }

  /** Apply one thread's decision (nextPausePhase, with no usage): the pause's fields, its logs, timers and steps. */
  function apply(t, live, p, d, thresholds, pass) {
    const { threadId } = t;
    if (d.hold) pass.hold.add(threadId);
    if (d.look) armedLooked.set(threadId, d.look);
    if (d.check) checkUsage(t, live, thresholds, pass.pickConfig);
    if (!p) return;
    if (d.woken) {
      p.woken = true;
      persist();
    }
    if (d.awaited) applyAwaited(threadId, p, d.awaited);
    if (d.pendingRecord) {
      state.threads[threadId] = { bot: p.bot, key: d.pendingRecord, status: "completed", at: isoNow(), outcome: "pause-pending" };
      persist();
    }
    if (d.next === "drop") return drop(threadId, p, d.reason);
    if (d.ended) {
      p.phase = d.next;
      p.endedRunId = d.ended.runId;
      p.endedAt = d.ended.at ?? isoNow();
      persist();
    }
    if (d.fields) {
      Object.assign(p, d.fields);
      persist();
      log("pause-ready", { bot: p.bot, threadId, compacted: p.compacted, resumeAt: p.resumeAt });
    }
    if (d.ask) inFlight(threadId, () => ask(threadId, p));
    if (d.resolveStart) inFlight(threadId, () => reconcileStart(threadId, p, typeof d.resolveStart === "object" ? d.resolveStart : {}));
    if (d.compact) inFlight(threadId, () => compact(threadId, p));
    if (d.scheduleAt !== undefined) scheduleAt(threadId, d.scheduleAt);
    if (d.wake) pass.items.push(wakeItem(threadId, p, live, pass.pickConfig));
    if (d.lookAt) lookAtUsage(t, live, p, d.lookAt.due, pass);
    if (d.then) apply(t, live, p, d.then, thresholds, pass);
  }

  /** The compaction that outlasted the cap ended: the pause goes on from its end (see awaitedEnd in phase.js). */
  function applyAwaited(threadId, p, awaited) {
    p.lastRunId = awaited.lastRunId;
    delete p.awaitRunId;
    if (awaited.recordCovers) state.threads[threadId].covers = awaited.recordCovers;
    if (awaited.covers) p.covers = awaited.covers;
    p.compacted = awaited.compacted;
    persist();
  }

  /**
   * A paused pause's usage look (at `resumeAt` when `due`, else before the reset): read the usage, then resume,
   * reschedule or note what it shows (nextPausePhase with the read).
   */
  function lookAtUsage(t, live, p, due, { config, settings, pickConfig }) {
    const { threadId } = t;
    lastCheck.set(threadId, nowMs());
    inFlight(threadId, async () => {
      // resume() checks the thread again: a follow-up may have come and gone during the read.
      const thresholds = resolvePauseThresholds(t, config, settings);
      const usage = await deps.usageFor(threadId);
      if (state.pauses[threadId] !== p) return;
      const d = nextPausePhase(p, live, usage, thresholds, nowMs(), { track: t, pickConfig, due });
      if (d.thresholds) {
        p.thresholds = d.thresholds;
        persist();
      }
      if (d.blockersMissing === "set") {
        p.blockersMissingSince = isoNow();
        persist();
      } else if (d.blockersMissing === "clear") {
        delete p.blockersMissingSince;
        persist();
      }
      if (d.blockerGone) log("pause-blocker-gone", { bot: p.bot, threadId, since: d.blockerGone });
      if (d.reschedule && reschedule(threadId, p, d.reschedule, pickConfig)) return;
      if (d.resume) return resume(threadId, p, { reason: d.resume });
    });
  }

  /**
   * The windows under their thresholds now (`low`) reset at another time than the one the pause waits for: wait for
   * theirs. Sooner (a weekly window under a pause kept from before the split, now above its own threshold, while the
   * 5-hour one is still low), later (a weekly window that went under its threshold during a 5-hour pause), or unknown
   * (a low window with no reset time: it then resumes once the usage is back). The new low windows join the ones the
   * pause waits on. A notice of this pause folded into the thread's next wake (notices.js) follows the new time, so it
   * isn't sent as missed while the pause still waits. The window that now decides the resume becomes the pause's
   * (`pauseWindow`, `pauseAt`, first of `windows`), so a wake sent later names the window it actually waits for. A reset
   * within RESET_SAME_MS of the one it has is the same reset (a provider that works its reset time out from "resets in
   * N s" reports it a little differently on each read). Returns whether it changed.
   */
  function reschedule(threadId, p, low, pickConfig = null) {
    if (state.pauses[threadId] !== p) return false;
    const at = Date.parse(low.resetAt ?? "");
    const was = Date.parse(p.resetAt ?? "");
    if (Number.isFinite(at) ? Number.isFinite(was) && Math.abs(at - was) < RESET_SAME_MS : !Number.isFinite(was)) return false;
    p.resetAt = Number.isFinite(at) ? new Date(at).toISOString() : null;
    p.resumeAt = Number.isFinite(at) ? new Date(at + RESUME_MARGIN_MS).toISOString() : null;
    const deciding = low.windows[0];
    p.pauseAt = deciding.pauseAt;
    p.pauseWindow = deciding.scope;
    p.percentLeft = low.percentLeft;
    // The ones low now first; the rest still hold the pause until a read shows them (blockersKnown), but are no longer
    // listed as low in its wake (`current: false`).
    const lowIds = new Set(low.windows.map((w) => w.id));
    p.windows = [...low.windows, ...(p.windows ?? []).filter((w) => !lowIds.has(w.id)).map((w) => ({ ...w, current: false }))];
    const rec = state.threads[threadId];
    if (rec?.key === p.wakeKey && rec.outcome === "folded") {
      if (p.resumeAt) rec.wakeBy = new Date(Date.parse(p.resumeAt) + NOTICE_GRACE_MS).toISOString();
      else delete rec.wakeBy;
      if (rec.payload) rec.payload = { ...rec.payload, ...wakeFields(p, pickConfig) };
    }
    persist();
    scheduler.forget(threadId);
    if (p.resumeAt) scheduleAt(threadId, Date.parse(p.resumeAt));
    log("pause-rescheduled", { bot: p.bot, threadId, resetAt: p.resetAt, resumeAt: p.resumeAt });
    return true;
  }

  /**
   * A run's end found behind a newer run (planHiddenEnds) that the pause stands for: a completion of the paused run or
   * of the compaction's run right after it (once the compaction has been asked for), once the pause has taken the
   * paused run's end over (`compacting` on) and while its wake is not yet recorded. Never while it is still `asked`
   * (an end found then is one the pause never took over: the thread moved on, see plan), nor a later run's (a
   * follow-up: its end is its own). Ids that carry no run number are covered from the paused run on, as before.
   */
  function coversHiddenEnd(threadId, runId, status) {
    const p = state.pauses[threadId];
    if (!p || p.phase === ARMED || p.phase === "asked" || status !== "completed") return false;
    const base = runOrdinal(p.endedRunId ?? p.runId);
    const n = runOrdinal(runId);
    // The compaction's own run exists only once it was asked for and went out (a refused one starts none).
    if (n < base || (base > 0 && n > base + (p.compactRequestedAt && !p.compactError ? 1 : 0))) return false;
    return p.phase !== "paused" || state.threads[threadId]?.key !== p.wakeKey;
  }

  /** Drop what is kept for threads that are gone (see pruneThreadCaches in lib/watcher/core/evaluate.js). */
  function prune(gone) {
    for (const map of [lastCheck, dryLogged, notSteerable, armedLooked, askIds]) for (const id of [...map.keys()]) if (gone(id)) map.delete(id);
    scheduler.prune(gone);
  }

  return { plan, coversHiddenEnd, prune, get on() { return on; } };
}
