import { JOB_RUNNING_STATUS, LIMIT_STATUS, STALLED_STATUS, TERMINAL_RUN_STATUSES } from "../../wake/statuses.js";
import { PAUSED_STATUS } from "../../wake/statuses.js";

/** Run and wake-key helpers shared by the watcher core's parts. Pure: no state of their own. */

export const BUSY_RUN_STATUSES = new Set(["preparing", "starting", "running", "waiting", "queued"]);

export const isBusy = (live) => live.activeRunId != null || BUSY_RUN_STATUSES.has(live.status);

/** The run end a wake status stands for: a `limit` wake is a `failed` run. */
export const runEndStatus = (status) => (status === LIMIT_STATUS ? "failed" : status);

/** T3 run ids end in ":ordinal:<n>"; others sort as found. */
export const ordinalOf = (runId) => {
  const m = /(\d+)$/.exec(String(runId));
  return m ? Number(m[1]) : 0;
};

const RUN_KEYED = new Set([...TERMINAL_RUN_STATUSES, STALLED_STATUS, "idle-unsettled", PAUSED_STATUS]);

/** The run a recorded state is about (`<status>:<runId>`, `job-running:<runId>#<n>`), else null. */
export function runOfKey(key) {
  const sep = typeof key === "string" ? key.indexOf(":") : -1;
  if (sep < 0) return null;
  const kind = key.slice(0, sep);
  if (kind === JOB_RUNNING_STATUS) return key.slice(sep + 1).replace(/#\d+$/, "");
  return RUN_KEYED.has(kind) ? key.slice(sep + 1) : null;
}

/** The recorded state `rec` is about a later run than `runId` (questions and approvals carry no run). */
export function newerRunRecorded(rec, runId) {
  const key = rec?.key;
  const sep = key ? key.indexOf(":") : -1;
  if (sep < 0 || !RUN_KEYED.has(key.slice(0, sep))) return false;
  return ordinalOf(key.slice(sep + 1)) > ordinalOf(runId);
}
