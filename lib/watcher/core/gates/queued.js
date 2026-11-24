import { kind as completed } from "../../../wake/kinds/completed.js";
import { runOfKey } from "../runs.js";

/**
 * Until when a `completed` waits for the follow-up queued behind it (the bot's `holdWhileQueued`, lib/wake/policy.js):
 * the thread's latest run is a follow-up only queued, not started, with nothing running. It is held (left unrecorded)
 * until that follow-up starts (its end is then folded into the follow-up's wake, as moved on) or, at most, a stall window
 * after the end; null when it isn't held. Never a final, looked-up, released or failed end: those go out as before.
 */
function queuedHoldUntil(item, view) {
  const current = view.current;
  if (!current || item.payload.status !== completed.status || item.payload.awaiting || item.final || item.hidden || item.earlierEnd || item.poolRelease || item.groupRelease || item.capRelease) return null;
  if (view.policy()?.holdWhileQueued !== true) return null;
  const queuedOnly = current.status === "queued" && current.activeRunId == null && !current.latestRunStartedAt && current.latestRunId !== runOfKey(item.key);
  if (!queuedOnly) return null;
  const end = Date.parse(item.payload.at ?? "");
  const until = (Number.isFinite(end) ? end : view.nowMs()) + view.stallMs;
  return view.nowMs() < until ? until : null;
}

/** A follow-up is queued behind this completed (holdWhileQueued): it waits for that run, left unrecorded, looked at again at `hold.until`. */
export const gate = Object.freeze({
  name: "queued",
  check(item, view) {
    const until = queuedHoldUntil(item, view);
    if (until === null) return null;
    return { event: "hold-queued", once: true, fields: { until: new Date(until).toISOString() }, outcome: null, hold: { until } };
  },
});
