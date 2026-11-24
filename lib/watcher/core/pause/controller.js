import { buildNotifyPayload } from "../../../wake/payload.js";
import { deriveNotifyState } from "../../../wake/derive.js";
import { isShellThreadSettled } from "../../../shell-thread.js";
import { APPROVAL_STATUS, isBusy, isLimitStopped, PAUSED_STATUS, QUESTION_STATUS } from "../../../wake/statuses.js";
import { ordinalOf as defaultRunOrdinal } from "../runs.js";
import { HELD_STATES } from "../../../state/takeover-store.js";
import { askedRunGoing, createPauseActions } from "./actions.js";
import { windowScope } from "../../../usage/windows.js";
import {
  BLOCKER_GONE_MS,
  blockersKnown,
  ARMED,
  COMPACT_WAIT_MS,
  lowUsage,
  PAUSE_CHECK_MS,
  PAUSE_WINDOW_NAMES,
  pauseOn,
  pauseRecovered,
  pauseReleased,
  resolvePauseThresholds,
  thresholdLowered,
  RESUME_MARGIN_MS,
  usageRecovered,
} from "../../../usage/pause/policy.js";
import { NOTICE_GRACE_MS } from "../constants.js";

/** Two reset times this close are the same reset, read twice (see reschedule). */
const RESET_SAME_MS = 60_000;
/** An armed pause's run that could be asked is looked at again this soon when the look asked nothing. */
const ARMED_RETRY_MS = 5_000;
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
 * it) gets an `armed` pause: nothing is sent for it, and the next run that starts is asked (planArmed). Else:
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
 * This module plans each pass (plan); lib/watcher/core/pause/actions.js sends, lib/watcher/core/pause/schedulers.js
 * times the next look, lib/usage/pause/policy.js holds the thresholds and checks.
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
  /** threadId -> the run (and its state) an armed pause last looked at while it was there to ask (planArmed), in memory only */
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
    // An ask that went out may yet start a turn of its own: that turn is never asked again (see askIds).
    if (p.asked && p.messageId) askIds.set(threadId, p.messageId);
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

  const { checkUsage, ask, compact, resume } = createPauseActions({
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
   * the pause wake (the turn ended and the pause took it over); `items`: pause wakes to deliver.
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
    for (const t of tracked) {
      const { threadId } = t;
      const live = liveById.get(threadId);
      if (!live) continue;
      const p = state.pauses[threadId];
      const gone = live.deletedAt ? "deleted" : live.archivedAt ? "archived" : isShellThreadSettled(live) ? "settled" : null;
      if (!p) {
        const thresholds = resolvePauseThresholds(t, config, settings);
        if (!pauseOn(thresholds) || gone || isInFlight(threadId)) continue;
        // A running turn, or one that ended but whose wake is held for pending work (a subagent still going): usage under
        // a threshold records a pause for it either way (checkUsage), so the run after it is asked.
        const busy = isBusy(live);
        if ((!busy && !deps.heldForWork?.(live)) || live.pendingRuntimeRequest?.id || isHeldByUser(threadId)) continue;
        if (busy && (state.pauseAsked[threadId] === live.latestRunId || notSteerable.get(threadId) === live.latestRunId)) continue;
        const due = (lastCheck.get(threadId) ?? -Infinity) + PAUSE_CHECK_MS;
        if (nowMs() >= due) checkUsage(t, live, thresholds, pickConfig);
        continue;
      }
      // The user has the thread: do nothing more.
      if (HELD_STATES.has(takeovers[threadId]?.state)) {
        drop(threadId, p, "takeover");
        continue;
      }
      if (gone) {
        drop(threadId, p, gone);
        continue;
      }
      // Snoozed: the thread is on hold, so the watcher neither compacts nor resumes it (whoever picks it up sends
      // into it). Ended here, like a takeover, so nothing of it is left to go out after unsnooze.
      if (deps.snoozed?.(threadId)) {
        drop(threadId, p, "snoozed");
        continue;
      }
      // Armed (usage under a threshold, no running turn to ask): nothing is held, sent or resumed for it.
      if (p.phase === ARMED) {
        if (!isInFlight(threadId)) planArmed(t, live, p, config, settings, pickConfig, isHeldByUser);
        continue;
      }
      if (isInFlight(threadId)) {
        if (p.phase !== "asked") hold.add(threadId);
        continue;
      }
      if (p.phase === "asked") {
        // A later run is the latest and the asked one no longer runs: the asked run ended behind it (a follow-up, or
        // the ask itself started as a turn of its own after the run had ended). That end is its own: it goes out as
        // usual (folded into the later run's wake when the agent moved past it), and nothing more is sent.
        if (!askedRunGoing(live, p.runId) && live.latestRunId !== p.runId) {
          drop(threadId, p, "moved-on");
          continue;
        }
        const ended = !isBusy(live) && !live.pendingRuntimeRequest?.id && !deps.heldForWork?.(live);
        if (!ended) {
          // Not sent yet, and no threshold that tripped it is on any more (`pause-at --no-pause`, say): nothing is
          // asked, compacted or resumed. Once the ask went out the pause goes on, and resumes at once with the off text.
          if (!p.asked && pauseReleased(p, resolvePauseThresholds(t, config, settings), { config: pickConfig })) {
            drop(threadId, p, "off");
            continue;
          }
          // Not sent yet (a failed attempt, or a restart before it went out): again, with the same ids.
          // Never while a question or approval waits: the message would answer it.
          if (!p.asked && !live.pendingRuntimeRequest?.id && ready(threadId) && !(Date.parse(p.retryAt ?? "") > nowMs())) inFlight(threadId, () => ask(threadId, p));
          continue;
        }
        if (live.status !== "completed") {
          drop(threadId, p, `ended-${live.status}`);
          continue;
        }
        // The run ended without the ask in it (still to send, held for a question, or a pause kept from an older
        // version that queued it): it finished on its own. Its completed wake goes out as usual; nothing is compacted.
        if (p.asked !== "steer") {
          drop(threadId, p, "ended-on-its-own");
          continue;
        }
        p.phase = "compacting";
        p.endedRunId = live.latestRunId;
        p.endedAt = live.latestRunCompletedAt ?? isoNow();
        persist();
        hold.add(threadId);
        inFlight(threadId, () => compact(threadId, p));
        continue;
      }
      if (p.phase === "compacting") {
        // A question or approval that comes up meanwhile is not held: it wakes the bot as usual.
        if (!live.pendingRuntimeRequest?.id) hold.add(threadId);
        if (!p.compactRequestedAt) {
          if (ready(threadId)) inFlight(threadId, () => compact(threadId, p));
          continue;
        }
        const timedOut = nowMs() - Date.parse(p.compactRequestedAt) >= COMPACT_WAIT_MS;
        const compactEnded = !isBusy(live) && live.latestRunId !== p.endedRunId;
        if (!p.compactError && !compactEnded && !timedOut) {
          scheduleAt(threadId, Date.parse(p.compactRequestedAt) + COMPACT_WAIT_MS);
          continue;
        }
        // The compaction itself hit the usage limit: that is a `limit` stop, woken as such (the planner
        // sends it once the hold is gone); T3's own recovery (armed by default, see `auto-resume`) resumes it.
        if (compactEnded && isLimitStopped(live)) {
          hold.delete(threadId);
          drop(threadId, p, "compaction-hit-limit");
          continue;
        }
        p.compacted = p.compactError ? false : compactEnded ? live.status === "completed" : "unknown";
        p.phase = "paused";
        p.wakeKey = `${PAUSED_STATUS}:${p.endedRunId}`;
        if (!p.compactError && !compactEnded && isBusy(live)) {
          // Still compacting at the cap: woken now, and the compaction's end is waited for before the resume.
          p.awaitRunId = live.latestRunId;
          p.lastRunId = null;
        } else {
          p.lastRunId = live.latestRunId;
          // The compaction's completed end: the pause wake stands for it. Anything else (a failure) wakes as usual.
          const now = deriveNotifyState(live, nowMs(), { ignoreHold: true });
          if (now?.status === "completed" && now.key !== p.wakeKey) p.covers = now.key;
        }
        const reset = Date.parse(p.resetAt ?? "");
        p.resumeAt = Number.isFinite(reset) ? new Date(reset + RESUME_MARGIN_MS).toISOString() : null;
        persist();
        log("pause-ready", { bot: p.bot, threadId, compacted: p.compacted, resumeAt: p.resumeAt });
      }
      if (p.phase === "paused") {
        // Woken once its wake is recorded (whatever is recorded after it, e.g. a failed compaction's end).
        if (!p.woken && state.threads[threadId]?.key === p.wakeKey) {
          p.woken = true;
          persist();
        }
        if (!p.woken) {
          // A question or approval goes out first, as usual; the pause wake follows once it is answered.
          if (live.pendingRuntimeRequest?.id) continue;
          hold.add(threadId);
          items.push(wakeItem(threadId, p, live, pickConfig));
          continue;
        }
        if (p.awaitRunId) {
          // The compaction that outlasted the cap: wait for it, then go on from its end.
          // Still that run (a question or approval in it included: it wakes the bot as usual).
          if (live.latestRunId === p.awaitRunId && isBusy(live)) continue;
          if (live.latestRunId === p.awaitRunId && !isBusy(live)) {
            if (isLimitStopped(live)) {
              drop(threadId, p, "compaction-hit-limit");
              continue;
            }
            p.lastRunId = p.awaitRunId;
            delete p.awaitRunId;
            const end = deriveNotifyState(live, nowMs(), { ignoreHold: true });
            const rec = state.threads[threadId];
            if (end?.status === "completed" && rec?.key === p.wakeKey && !rec.covers) {
              // Only while the pause wake is still the thread's record: it then stands for this end too.
              rec.covers = end.key;
              p.covers = end.key;
            } else if (end?.status === "completed") {
              // A question or approval in the compaction woke the bot after the pause wake: the compaction's end
              // is still the pause's (it wakes nobody), recorded below.
              p.covers = end.key;
            }
            p.compacted = live.status === "completed";
            persist();
          }
        }
        // The compaction's end stands for itself in the record while the thread is still at it: a question or
        // approval wake recorded over it (its delivery may land after the end) would otherwise let it wake the bot.
        const rec = state.threads[threadId];
        if (
          p.covers &&
          !p.awaitRunId &&
          rec?.key !== p.covers &&
          rec?.covers !== p.covers &&
          (rec?.status === QUESTION_STATUS || rec?.status === APPROVAL_STATUS) &&
          deriveNotifyState(live, nowMs(), { ignoreHold: true })?.key === p.covers
        ) {
          state.threads[threadId] = { bot: p.bot, key: p.covers, status: "completed", at: isoNow(), outcome: "pause-pending" };
          persist();
        }
        const movedOn = isBusy(live) || live.latestRunId !== p.lastRunId || Boolean(live.pendingRuntimeRequest?.id);
        if (movedOn) {
          drop(threadId, p, "moved-on");
          continue;
        }
        // Usage is looked at again before every resume. At `resumeAt`: once, then it resumes unless a window is under
        // its threshold now (one that went low meanwhile, a weekly one during a 5-hour pause, say), when it waits for
        // that window's reset instead (an unreadable usage resumes, as before). Until the reset (not in the minute after
        // it, when a window past its reset no longer counts but the provider may not have turned it over yet): every
        // PAUSE_CHECK_MS, resuming early once every window that tripped the pause is known and back at or above its
        // threshold (a threshold lowered since, or with no reset known) and none is under its own, and following the low windows' reset when it moves (with no reset time
        // known, that is the only way it resumes).
        const resumeAt = Date.parse(p.resumeAt ?? "");
        const reset = Date.parse(p.resetAt ?? "");
        const due = Number.isFinite(resumeAt) && nowMs() >= resumeAt;
        if (Number.isFinite(resumeAt) && !due) scheduleAt(threadId, resumeAt);
        const beforeReset = !Number.isFinite(reset) || nowMs() < reset;
        const look = due ? ready(threadId) : beforeReset && nowMs() >= (lastCheck.get(threadId) ?? -Infinity) + PAUSE_CHECK_MS;
        if (look) {
          lastCheck.set(threadId, nowMs());
          inFlight(threadId, async () => {
            // resume() checks the thread again: a follow-up may have come and gone during the read.
            const model = p.model ?? live?.modelSelection?.model ?? t.model ?? null;
            const instanceId = p.instanceId ?? live?.providerInstanceId ?? live?.modelSelection?.instanceId ?? t.instanceId ?? null;
            // The thread's thresholds as they are now: changed since (`pause-at`, `send --pause-at`, the bot's or the
            // dispatcher's), or a pause kept from before the split, whose old single threshold is the thread's 5-hour one.
            const { session, weekly } = resolvePauseThresholds(t, config, settings);
            const thresholds = { session, weekly };
            const usage = await deps.usageFor(threadId);
            if (state.pauses[threadId] !== p) return;
            if (p.thresholds?.session !== session || p.thresholds?.weekly !== weekly) {
              p.thresholds = thresholds;
              persist();
            }
            const opts = { instanceId, model, config: pickConfig };
            const low = lowUsage(usage, thresholds, opts);
            if (due) {
              if (low && reschedule(threadId, p, low, pickConfig)) return;
              return resume(threadId, p);
            }
            // Before a known reset, only a threshold lowered since the pause (thresholdLowered) brings the resume forward:
            // at once (below) or to a sooner reset (further down). Every early resume says usage is back above the
            // threshold, the reset unknown included: nothing says the limit reset.
            const lowered = !Number.isFinite(reset) || thresholdLowered(p, thresholds, opts);
            if (pauseRecovered(usage, p, thresholds, opts)) {
              if (pauseReleased(p, thresholds, opts)) return resume(threadId, p, { reason: "off" });
              if (lowered) return resume(threadId, p, { reason: "recovered" });
            }
            // With no reset time known, a window that held it and has dropped out of every read (the rest recovered)
            // for BLOCKER_GONE_MS is taken as gone: nothing else would ever resume the thread.
            if (usageRecovered(usage, thresholds, opts) && !blockersKnown(usage, p, thresholds, opts)) {
              if (!p.blockersMissingSince) {
                p.blockersMissingSince = isoNow();
                persist();
              } else if (!Number.isFinite(reset) && nowMs() - Date.parse(p.blockersMissingSince) >= BLOCKER_GONE_MS) {
                log("pause-blocker-gone", { bot: p.bot, threadId, since: p.blockersMissingSince });
                return resume(threadId, p, { reason: "recovered" });
              }
            } else if (p.blockersMissingSince) {
              delete p.blockersMissingSince;
              persist();
            }
            // Sooner (or a time where none was known) only on a read that shows every window still holding the pause
            // (one that leaves the weekly window out, after a weekly pause, would otherwise bring the resume forward to a
            // 5-hour reset with nothing known of the weekly one), and only for a threshold lowered since: a weekly window
            // that climbed back over an unchanged one by itself must not hand the pause to a sooner 5-hour reset. Later
            // is always taken: it only waits longer.
            if (low && (laterReset(p, low) || (lowered && blockersKnown(usage, p, thresholds, opts)))) reschedule(threadId, p, low, pickConfig);
          });
        }
      }
    }
    return { hold, items };
  }

  /**
   * One look at an armed pause (see arm in actions.js): the run that starts is asked at once (checkUsage turns the pause
   * into an ordinary one, or ends it when usage is back above the thresholds); meanwhile usage is looked at every
   * PAUSE_CHECK_MS, which ends the pause once it is back above them. No threshold that tripped it on any more: the pause
   * ends (nothing was sent, so nothing is resumed).
   */
  function planArmed(t, live, p, config, settings, pickConfig, isHeldByUser) {
    const { threadId } = t;
    const thresholds = resolvePauseThresholds(t, config, settings);
    if (pauseReleased(p, thresholds, { config: pickConfig })) {
      drop(threadId, p, "off");
      return;
    }
    const runId = live.latestRunId ?? null;
    const askable =
      isBusy(live) && !live.pendingRuntimeRequest?.id && !isHeldByUser(threadId) && (live.activeRunId ?? runId) === runId && state.pauseAsked[threadId] !== runId && notSteerable.get(threadId) !== runId;
    if (isBusy(live) && (live.activeRunId ?? runId) === runId && !askable) {
      // A run that is never to be asked (asked already, or one the provider can't steer): the pause has nothing to wait
      // for. The user having the thread, or a question waiting, is left alone: the run is asked once that is over.
      if (state.pauseAsked[threadId] === runId) drop(threadId, p, "already-asked");
      else if (notSteerable.get(threadId) === runId) drop(threadId, p, "cannot-steer");
      return;
    }
    // A run to ask, not looked at yet: now, not after the usual wait; and again soon when that look asked nothing (a usage
    // read that failed, say).
    const look = `${runId}|${live.status}|${live.activeRunId ?? ""}`;
    const fresh = askable && (armedLooked.get(threadId) !== look || nowMs() >= (lastCheck.get(threadId) ?? -Infinity) + ARMED_RETRY_MS);
    if (askable) armedLooked.set(threadId, look);
    if (fresh || nowMs() >= (lastCheck.get(threadId) ?? -Infinity) + PAUSE_CHECK_MS) checkUsage(t, live, thresholds, pickConfig);
  }

  /** `low`'s reset is later than the one the pause waits for (unknown counts as latest; a known one is never later). */
  function laterReset(p, low) {
    const now = Date.parse(p.resetAt ?? "");
    const next = Date.parse(low.resetAt ?? "");
    return Number.isFinite(now) && (!Number.isFinite(next) || next >= now + RESET_SAME_MS);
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
