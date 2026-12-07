import { isShellThreadSettled } from "../../../shell-thread.js";
import { kind as completed } from "../../../wake/kinds/completed.js";
import { STALE_DROPPED } from "../stale.js";
import { BOT_SETTLE_SLACK_MS, MERGE_CLOCK_SKEW_MS, MERGE_REPORT_LAG_MS } from "../constants.js";

/** The ends a final wake carries that the bot must act on: a failure, a stall. */
const MUST_ACT_ENDS = new Set(["failed", "interrupted", "cancelled", "rolled_back", "stalled"]);

/**
 * A settled thread's final wake is dropped (the bot's `settledFinal: "drop"`, lib/wake/policy.js): the thread is done and
 * nothing waits on the bot. Not when a merge the bot queued for its PR still has to report (that wake tells it, and this
 * one folds it), when its wake group folds its merges (groups.js holds it for the group's one wake), nor when the bot
 * keeps the thread open (`keep-open`: it means to carry on with it, keep-open.js unsettles it), nor when the thread settled
 * itself in the turn this wake ends (selfSettledInFinalTurn): the bot never heard that turn end, and only this wake tells it.
 * A settle that a merge of its PR made, the bot told of that merge since (settledOnMerge), still drops: the merge's wake was it.
 * Only a `completed` that awaits nothing: a failure, a stall or a turn that asked the bot something still goes out. Read in
 * that order, each only once the ones before it let the wake drop; a read that fails keeps the wake.
 */
function dropsSettledFinal(item, view) {
  const policy = view.policy();
  if (policy?.settledFinal !== "drop") return false;
  if (item.payload.status !== completed.status || item.payload.awaiting || item.payload.unstarted) return false;
  // Its own end only: a wake about an earlier run (`earlierEnd`) means the bot was told of the last turn's end already.
  if (!item.earlierEnd && selfSettledInFinalTurn(view.current, view.botMark()) && !settledOnMerge(view.current, view.mergeReports())) return false;
  // Nor when an end it carries is one the bot must act on (a failure, a stall).
  if (view.carriedEnds().some((e) => MUST_ACT_ENDS.has(e.status) && !e.unstarted)) return false;
  if (policy.groupMerges === true && view.inGroup()) return false;
  if (view.keptOpen()) return false;
  return !view.mergePending();
}

/**
 * A settled thread's final wake, nothing waiting on the bot (dropsSettledFinal): dropped with the ends it carried
 * (`clearFolds`), recorded as told, so no final wake is planned for it again.
 */
export const gate = Object.freeze({
  name: "settled-final",
  check(item, view) {
    const current = view.current;
    if (!item.final || !current || !isShellThreadSettled(current) || !dropsSettledFinal(item, view)) return null;
    return {
      event: "skip-settled-final",
      once: true,
      fields: item.earlierEnd ? { earlierEnd: true } : {},
      clearFolds: true,
      outcome: STALE_DROPPED,
      reason: "settled-final",
      record: { payload: item.payload },
    };
  },
});

/**
 * The thread settled itself in its last turn: its settle is within BOT_SETTLE_SLACK_MS of that run's end and the bot has no
 * settle mark on it from that turn's end on (`botSettledAt`; an older one is not this settle, as in finals.js settledByBot).
 * A user's archive a while after the turn, or the bot's own settle, is not one; an archive within the slack can't be told
 * apart and counts. Pure: `live` is the thread now, `mark` the bot's marks on it (stale.js).
 */
export function selfSettledInFinalTurn(live, mark) {
  const settled = Date.parse(live?.settledAt ?? "");
  const end = Date.parse(live?.latestRunCompletedAt ?? "");
  if (!Number.isFinite(settled) || !Number.isFinite(end) || Math.abs(settled - end) > BOT_SETTLE_SLACK_MS) return false;
  return !(Date.parse(mark?.settledAt ?? "") >= end - BOT_SETTLE_SLACK_MS);
}

/**
 * The settle `live` shows is one a merge the bot was told of made (`reports`, `{ at, mergedAt }`): GitHub merged it during
 * the thread's last run, at most MERGE_REPORT_LAG_MS before that settle and not after it (MERGE_CLOCK_SKEW_MS aside);
 * with no merge time known, its wake went out from the settle (give or take BOT_SETTLE_SLACK_MS) to MERGE_REPORT_LAG_MS
 * after it. A merge of an earlier turn, or one after the settle, didn't make it.
 */
export function settledOnMerge(live, reports) {
  const settled = Date.parse(live?.settledAt ?? "");
  const runStart = Date.parse(live?.latestRunStartedAt ?? "");
  const inRun = (ms) => !(ms < runStart);
  return reports.some(({ at, mergedAt }) => {
    const merged = Date.parse(mergedAt ?? "");
    if (Number.isFinite(merged)) return inRun(merged) && merged >= settled - MERGE_REPORT_LAG_MS && merged <= settled + MERGE_CLOCK_SKEW_MS;
    const told = Date.parse(at ?? "");
    return inRun(told) && told >= settled - BOT_SETTLE_SLACK_MS && told <= settled + MERGE_REPORT_LAG_MS;
  });
}
