import { isCommandCapOnly, isUnstartedEnd } from "../../../wake/derive.js";
import { userSupersededCommandCapHold } from "../planning.js";
import { runOfKey } from "../runs.js";

function supersededCommandCapCompletion(item, view) {
  const current = view.current;
  if (!current || item.payload?.status !== "completed" || !view.heldSeen()) return false;
  if (view.runOrdinal(current.latestRunId) !== view.runOrdinal(runOfKey(item.key)) + 1) return false;
  const holding = view.heldWork();
  return isCommandCapOnly(holding) && userSupersededCommandCapHold(current, item.payload?.at);
}

/**
 * This completion was seen held for pending work after it was planned. Still held: it waits (left unrecorded, planned
 * again once the work ends with the thread still completed). The thread moved on (the work's end started the next run, or
 * a follow-up stopped unstarted while it is out): it is never sent, and the thread's next wake lists it (`fold`). Behind a
 * follow-up stopped unstarted, nothing has taken this turn's place yet: the record doesn't stand for that stop (no
 * `covers`), so the thread's latest state is still decided once the work ends. The work ended and the run right after
 * this one stopped unstarted and is the latest: nothing took this turn's place, so it goes on.
 */
export const gate = Object.freeze({
  name: "pending-work",
  check(item, view) {
    if (item.final || !view.heldSeen()) return null;
    const current = view.current;
    if (!current) return null;
    const holding = view.holding();
    if (item.key === `completed:${current.latestRunId}` && current.status === "completed") return holding ? { event: "hold-pending-work", outcome: null } : null;
    if (holding || !isUnstartedEnd(current) || view.runOrdinal(current.latestRunId) !== view.runOrdinal(runOfKey(item.key)) + 1) {
      if (supersededCommandCapCompletion(item, view)) return null;
      return { event: "hold-pending-work", fields: { dropped: true }, fold: true, outcome: "delegated-pending", uncovered: isUnstartedEnd(current) };
    }
    return null;
  },
});
