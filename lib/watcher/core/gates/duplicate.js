import { CAP_HELD } from "../cap.js";
import { duplicateOf } from "../planning.js";

/**
 * Sent once already, by this watcher or an earlier one (the state came back after another was recorded over it, or a
 * restart planned it again; a final wake too). Recorded with when it went out and its re-sends so far, so it is still
 * re-sent (on that wake's count, not a new one) if the bot has not read the thread since; not over a wake the thread's
 * cap holds (cap.js), which stands with the count of what it stands for.
 */
export const gate = Object.freeze({
  name: "duplicate",
  check(item, view) {
    const sent = view.woken();
    if (!sent) return null;
    return {
      event: "duplicate-wake-blocked",
      fields: { key: item.key },
      outcome: view.rec?.outcome !== CAP_HELD ? "duplicate" : null,
      record: { payload: item.payload, ...duplicateOf(sent) },
    };
  },
});
