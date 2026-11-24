import { kind as jobRunning } from "../../../wake/kinds/job-running.js";

/** The jobs ended (or the thread moved on) since this job-running wake was planned: not sent, left unrecorded. */
export const gate = Object.freeze({
  name: "jobs-ended",
  check: (item, view) => (item.payload.status === jobRunning.status && !view.jobHoldActive() ? { event: "skip-jobs-ended", outcome: null } : null),
});
