import { TERMINAL_RUN_STATUSES } from "../../../wake/run-status.js";
import { kind as pausedLowUsage } from "../../../wake/kinds/paused-low-usage.js";
import { runEndStatus } from "../runs.js";

/** A run's end the low-usage pause took over: its pause wake goes out instead (left unrecorded). */
export const gate = Object.freeze({
  name: "pause-pending",
  check(item, view) {
    const status = item.payload.status;
    if (!view.pauseHeld() || status === pausedLowUsage.status || !TERMINAL_RUN_STATUSES.has(runEndStatus(status))) return null;
    return { event: "skip-pause-pending", outcome: null };
  },
});
