import { JOB_RUNNING_STATUS, LIMIT_STATUS, PAUSED_STATUS, STALLED_STATUS } from "../../wake/statuses.js";
import { TERMINAL_RUN_STATUSES } from "../../wake/run-status.js";


/** Run and wake-key helpers shared by the watcher core's parts and the low-usage pause. Pure: no state of their own. */

/** The run end a wake status stands for: a `limit` wake is a `failed` run. */
export const runEndStatus = (status) => (status === LIMIT_STATUS ? "failed" : status);

/** T3 run ids end in ":ordinal:<n>"; others sort as found. */
export const ordinalOf = (runId) => {
  const m = /(\d+)$/.exec(String(runId ?? ""));
  return m ? Number(m[1]) : 0;
};

const RUN_KEYED = new Set([...TERMINAL_RUN_STATUSES, STALLED_STATUS, "idle-unsettled", PAUSED_STATUS]);

/** The status a recorded state's key names (`<status>:<id>`), else null. */
export function statusOfKey(key) {
  const sep = typeof key === "string" ? key.indexOf(":") : -1;
  return sep < 0 ? null : key.slice(0, sep);
}

/** The run a recorded state is about (`<status>:<runId>`, `job-running:<runId>#<n>`), else null. */
export function runOfKey(key) {
  const sep = typeof key === "string" ? key.indexOf(":") : -1;
  if (sep < 0) return null;
  const kind = key.slice(0, sep);
  if (kind === JOB_RUNNING_STATUS) return key.slice(sep + 1).replace(/#\d+$/, "");
  return RUN_KEYED.has(kind) ? key.slice(sep + 1) : null;
}

/**
 * The key of a later run's end that a completion of hidden run `h` stands for: that run ended without
 * starting, so it produced no finished turn. Either recorded (marked `unstarted`, or still the latest
 * run with no start), or the thread's latest state now. Newest of these; else null.
 * Exported for snapshot.js (planHiddenEnds).
 * @param {(runId: string) => number} [runOrdinal] backend-specific run ordering; defaults to T3's trailing-digit extractor.
 */
export function unstartedEndAfter(h, rec, live, runOrdinal = ordinalOf) {
  const laterRun = (runId) => Boolean(runId) && runOrdinal(runId) > runOrdinal(h.runId);
  const recRun = runOfKey(rec?.key);
  const recorded =
    laterRun(recRun) &&
    runEndStatus(rec.status) !== "completed" &&
    TERMINAL_RUN_STATUSES.has(runEndStatus(rec.status)) &&
    (rec.unstarted || (live.latestRunId === recRun && !live.latestRunStartedAt))
      ? rec.key
      : null;
  const current =
    laterRun(live.latestRunId) && !live.latestRunStartedAt && live.status !== "completed" && TERMINAL_RUN_STATUSES.has(live.status)
      ? `${live.status}:${live.latestRunId}`
      : null;
  if (recorded && current) return runOrdinal(runOfKey(current)) > runOrdinal(recRun) ? current : recorded;
  return current ?? recorded;
}

/** A run after hidden run `h` has started: the thread's latest one, the one going now, or one looked up behind it. */
export const laterRunStarted = (live, q, h) =>
  Boolean(live.latestRunStartedAt) || (live.activeRunId != null && live.activeRunId !== h.runId) || q.some((o) => o !== h && !o.done && o.started && !o.unstarted);

/**
 * The recorded state `rec` is about a later run than `runId` (questions and approvals carry no run).
 * @param {(runId: string) => number} [runOrdinal] backend-specific run ordering; defaults to T3's trailing-digit extractor.
 */
export function newerRunRecorded(rec, runId, runOrdinal = ordinalOf) {
  const key = rec?.key;
  const sep = key ? key.indexOf(":") : -1;
  if (sep < 0 || !RUN_KEYED.has(key.slice(0, sep))) return false;
  return runOrdinal(key.slice(sep + 1)) > runOrdinal(runId);
}
