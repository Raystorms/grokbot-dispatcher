import { resolveMonitorHoldMs, resolveStallMs } from "../../wake/derive.js";
import { resolveGroupHoldMs } from "../../wake/group.js";
import { resolveJobHoldMs } from "../../worktree/jobs/index.js";
import { resolveWorktreeStallMs } from "./stall-worktree.js";

/**
 * The watcher core's hold times for a notify config: the stall window, the job-hold cap, the monitor cap, the worktree
 * stall window and the wake-group hold cap. Each is the fixed value in `deps` when it is a finite number (tests),
 * otherwise its resolver's reading of `deps.env` and the config (undefined before the first pass reads one).
 * @param {{ env?: Record<string, string | undefined>, stallMs?: number, jobHoldMs?: number, monitorHoldMs?: number,
 *   worktreeStallMs?: number, groupHoldMs?: number }} deps
 */
export function createHoldTimes(deps) {
  // `deps` is read on each call, as the core always has.
  const fixedOr = (key, resolve) => (config) => (Number.isFinite(deps[key]) ? deps[key] : resolve({ env: deps.env ?? {}, config }));
  return {
    stallMsFor: fixedOr("stallMs", resolveStallMs),
    jobHoldMsFor: fixedOr("jobHoldMs", resolveJobHoldMs),
    monitorHoldMsFor: fixedOr("monitorHoldMs", resolveMonitorHoldMs),
    worktreeStallMsFor: fixedOr("worktreeStallMs", resolveWorktreeStallMs),
    groupHoldMsFor: fixedOr("groupHoldMs", resolveGroupHoldMs),
  };
}
