import { STALE_DROPPED, staleReason } from "../stale.js";

/**
 * The thread was stopped, settled or archived after what this wake is about, or the bot's own stop or settle ended its
 * run (stale.js): the bot has moved on, so it is dropped (recorded as told: nothing sends it later). Before the settle
 * gates: a thread the bot settled owes no final wake for it either. A drop on the stop keeps when the stop was, so only a
 * stop that failed soon after brings it back (evaluate.js).
 */
export const gate = Object.freeze({
  name: "stale-thread",
  check(item, view) {
    const mark = view.botMark();
    const reason = staleReason(item, view.current, mark, { afterStop: view.policy()?.dropAfterStop === true });
    if (!reason) return null;
    const stopAt = reason === "stopped-thread" ? { stoppedAt: mark?.stoppedAt } : {};
    return { event: "skip-stale-thread", once: true, fields: { reason }, outcome: STALE_DROPPED, reason, record: { ...stopAt, payload: item.payload } };
  },
});
