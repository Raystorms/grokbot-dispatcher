import { hasPendingHold } from "../../../wake/derive.js";
import { claimedAway } from "../claims.js";
import { HELD_STATES } from "../../../state/takeover-store.js";
import { shownRequestId } from "../../../wake/helpers.js";

/**
 * What the delivery gates (index.js) read about a wake's thread, built once per wake by `deliver` (delivery.js). Every
 * read is made when a gate asks for it, at that moment, so a walk of the gates sees the thread as it is then (a wake is
 * walked again right before its POST), and a gate that isn't reached reads nothing: `heldForJobs` and `earlierRunJobs`
 * start a process scan when asked, as `deliver` always has, and only then.
 *
 * `current` is the thread now (undefined when the watcher no longer sees it) and `rec` its record; the rest are reads.
 * `opts`: what `deliver` owns: `gen` (the thread's handback generation when the delivery started), `takeoverOn`,
 * `botHasIt(item)` and `recordedPrUrls(threadId)`.
 * @param {object} ctx the core's shared context
 */
export function createGateView(ctx, item, { gen, takeoverOn, botHasIt, recordedPrUrls }) {
  const { deps, state, liveById } = ctx;
  const { threadId } = item;
  return {
    get current() {
      return liveById.get(threadId);
    },
    get rec() {
      return state.threads[threadId];
    },
    get stallMs() {
      return ctx.stallMs;
    },
    takeoverOn,
    nowMs: () => ctx.nowMs(),
    runOrdinal: (runId) => ctx.runOrdinal(runId),
    /** The bot's wake policy (lib/wake/policy.js). */
    policy: () => ctx.wakePolicyFor(item.bot),
    /** The bot's own stop and settle marks on the thread (stale.js). */
    botMark: () => ctx.botMarks?.get(threadId),
    /** An overdue notice's state is still the thread's (notices.js). */
    stillCurrent: () => ctx.notices.stillCurrent(threadId, item.key, item.covers),
    /** The thread is a settled member its wake group keeps (groups.js). */
    keepsSettled: () => ctx.groups.keepsSettled(threadId),
    inGroup: () => Boolean(ctx.groups.groupOf(threadId)),
    /** The ends folded for the thread's next wake (folds.js). */
    carriedEnds: () => ctx.folds.forWake(threadId, null),
    /** The bot keeps the thread open (keep-open.js); true when that can't be read. */
    keptOpen: () => {
      try {
        return deps.isKeptOpen?.(threadId) === true;
      } catch {
        return true;
      }
    },
    /** A merge the bot queued for the thread's PR still has to report (merge-watch.js); true when that can't be read. */
    mergePending: () => {
      try {
        return Boolean(ctx.mergeWake?.pendingFor?.(threadId, item.bot, recordedPrUrls(threadId)));
      } catch {
        return true;
      }
    },
    /** The succeeded merges of the thread the bot was told of, `{ at, mergedAt }` (merge-watch.js reportsFor); none when that can't be read. */
    mergeReports: () => {
      try {
        return ctx.mergeWake?.reportsFor?.(threadId, item.bot, recordedPrUrls(threadId)) ?? [];
      } catch {
        return [];
      }
    },
    /** The ledger's entry when this wake went out already (woken.js wasWoken), else null. */
    woken: () => ctx.woken.wasWoken(threadId, item.key, item.payload.status),
    /** The wake id of a newer wake the bot has that this one is behind (woken.js staleBehind), else null. */
    staleBehind: () => ctx.woken.staleBehind(item),
    /** This completion was seen held for pending work after it was planned (holds-tasks.js). */
    heldSeen: () => ctx.tasks.heldSeen.get(threadId)?.has(item.key),
    /** The thread now has pending work it is held for. */
    holding: () => hasPendingHold(ctx.holding(liveById.get(threadId))),
    /** The pending work holding the thread's wake now (holdingWork's list). */
    heldWork: () => ctx.holding(liveById.get(threadId)),
    /** The key of the thread's unwoken stall due now (finals.js unwokenStall), else undefined. */
    unwokenStallKey: () => ctx.finals.unwokenStall(threadId, liveById.get(threadId), item.bot)?.key,
    /** The request the thread shows waiting now: its own, else one of its delegated helpers' (lib/wake/helpers.js); null for none. */
    shownRequestId: () => shownRequestId(liveById.get(threadId), liveById),
    /** The key of the thread's state now (lib/wake/derive.js), else undefined. */
    derivedKey: () => ctx.derive(liveById.get(threadId))?.key,
    /** The low-usage pause holds the thread's turn. */
    pauseHeld: () => ctx.pauseHeld.has(threadId),
    /** The job hold of this wake's run is still on (holds-jobs.js). */
    jobHoldActive: () => ctx.jobs.jobHoldActive(threadId, item.runId),
    /** The user stepped in on the thread (lib/takeover.js); read only with takeover on. */
    takenOver: () => HELD_STATES.has(deps.readTakeovers().threads[threadId]?.state),
    snoozed: () => ctx.isSnoozed(threadId),
    /** A new user message in the thread is still being classified (step-in.js). */
    checking: () => ctx.stepIn.checking(threadId),
    /** "waiting" (the bot is mid `--wait` on the thread), "seen" (its wait returned this state) or null. */
    botHas: () => botHasIt(item),
    /** This completion waits for background jobs (holds-jobs.js heldForJobs: starts a scan when none ran yet). */
    heldForJobs: () => ctx.jobs.heldForJobs(item, liveById.get(threadId)),
    /** "send", "wait" or "drop" for an earlier run's end (holds-jobs.js earlierRunJobCheck: starts a scan when none ran yet). */
    earlierRunJobs: () => ctx.jobs.earlierRunJobCheck(item, liveById.get(threadId)),
    /** The user took the thread and handed it back, or another bot claimed it, since the delivery started (step-in.js, claims.js). */
    handedBack: () => ctx.stepIn.handbackGenOf(threadId) !== gen || claimedAway(ctx, threadId, item.bot),
    claimedAway: () => claimedAway(ctx, threadId, item.bot),
    /** The bot heard of this final wake's end otherwise, or never will (finals.js heard). */
    heard: () => ctx.finals.heard(threadId, item.key),
  };
}
