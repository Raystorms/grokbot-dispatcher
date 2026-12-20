import { isBusy, TERMINAL_RUN_STATUSES } from "../../../wake/run-status.js";
import { isCommandCapOnly } from "../../../wake/derive.js";
import { kind as stalled } from "../../../wake/kinds/stalled.js";
import { userSupersededCommandCapHold } from "../planning.js";
import { runEndStatus, runOfKey } from "../runs.js";

/** `item` (a run end or stall planned from the thread's state) is no longer what `current` shows. */
function isMovedOn(item, current, view) {
  const status = item.payload.status;
  // A settled member held for its wake group (groups.js keepsSettled): its release is the group's wake, not a state.
  if (item.groupRelease && view.keepsSettled()) return false;
  if (status === stalled.status) {
    // A worktree-stall wake fires after `completed` is already sent; `derive` returns `completed`, so the normal "moved
    // on" check would drop it. Moved on only if a new run started.
    if (item.worktreeStall) return Boolean(current && current.latestRunId !== runOfKey(item.key));
    if (item.unwoken) return view.unwokenStallKey() !== item.key && view.derivedKey() !== item.key;
    return view.derivedKey() !== item.key;
  }
  if (item.final || item.hiddenEnd || !TERMINAL_RUN_STATUSES.has(runEndStatus(status))) return false;
  if (!isBusy(current) && view.derivedKey() === item.key) return false;
  // A follow-up only queued, not started: it may yet be cancelled unstarted, which wakes nobody. Not moved on.
  return !(current.status === "queued" && current.activeRunId == null && !current.latestRunStartedAt);
}

/**
 * The thread moved on since this was planned: a run end or stall that is no longer its state (a queued run started, the
 * thread is busy again, the task's result started the next run, the task ended, or new activity restarted a stall's
 * window). Not sent: the next state's wake stands for it. Left unrecorded, so a later stall of the same run still goes
 * out; a run end is listed in the thread's next wake (`fold`). A run end looked up behind a newer run (planHiddenEnds) and
 * a final wake are never the thread's state, and an unwoken stall is checked against its own rule.
 */
export const gate = Object.freeze({
  name: "moved-on",
  check(item, view) {
    const current = view.current;
    if (!current || !isMovedOn(item, current, view)) return null;
    if (item.payload.status === stalled.status) return { event: "skip-stalled-moved-on", fields: { status: current.status }, outcome: null };
    if (
      item.payload.status === "completed" &&
      view.heldSeen() &&
      isCommandCapOnly(view.heldWork()) &&
      userSupersededCommandCapHold(current, item.payload?.at) &&
      view.runOrdinal(current.latestRunId) === view.runOrdinal(runOfKey(item.key)) + 1
    ) {
      return null;
    }
    return { event: "skip-moved-on", once: true, fields: { now: current.status }, fold: true, outcome: null };
  },
});
