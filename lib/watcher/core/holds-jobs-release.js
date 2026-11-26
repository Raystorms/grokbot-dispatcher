/** When a hold for background jobs lets its completed wake go (lib/watcher/core/holds-jobs.js). Pure. */
import { cpuRate, isDevServerJob } from "../../worktree/jobs/index.js";
import { BUSY_CPU_MS_PER_MIN, DEV_SERVER_IDLE_SAMPLE_MS } from "./constants.js";

/** Job records (or two looks shaped as them) show work going on: CPU used at BUSY_CPU_MS_PER_MIN or more between their looks. */
export const busyRate = (recs) => (cpuRate(recs).perMin ?? 0) >= BUSY_CPU_MS_PER_MIN;

/**
 * Whether a hold (`state.jobHolds[threadId]`) is done: "exited" once every process ended, "dev-servers-idle" once all
 * that still runs is dev servers sitting idle (a server a smoke check started, or one left up for the user to try: it
 * never exits on its own, so waiting would only hold the wake, and a group's, to the cap; the wake lists them as
 * running), "resample" when that needs a look first, else null (still held).
 *
 * Both are only as of a scan after the last exit: a step that exits may have started a worker that carries on (it joins
 * the job on that scan). Idle is the last two looks, both after the last exit and DEV_SERVER_IDLE_SAMPLE_MS apart or
 * more, seeing them use CPU under BUSY_CPU_MS_PER_MIN (busyRate): a `npm run dev` that is really a long build, or still
 * compiling, holds, and so does the look a compile child exited in (its CPU went with it).
 * @returns {"exited" | "dev-servers-idle" | "resample" | null}
 */
export function jobHoldRelease(jh) {
  const live = jh.procs.filter((p) => !p.endedAt);
  if (live.length && !onlyDevServers(jh.procs)) return null;
  const lastEnd = Math.max(...jh.procs.map((p) => Date.parse(p.endedAt ?? "")).filter(Number.isFinite));
  if (!live.length) return Date.parse(jh.sampledAt ?? jh.since) >= lastEnd ? "exited" : "resample";
  // A process new since the look before (no earlier sample of its own) counts all the CPU it used, as a stall's does: a
  // compile the server started between the looks is busy.
  const recs = jh.procs.map((p) => (p.endedAt || p.prevSampledAt ? p : { ...p, prevCpuMs: 0 }));
  const rate = cpuRate(recs);
  const idle = rate.perMin !== null && rate.fromMs >= lastEnd && rate.toMs - rate.fromMs >= DEV_SERVER_IDLE_SAMPLE_MS && !busyRate(recs);
  return idle ? "dev-servers-idle" : null;
}

/** Every job (tree) still running is a dev server (isDevServerJob). */
function onlyDevServers(recs) {
  const roots = new Set(recs.filter((r) => !r.endedAt).map((r) => r.rootPid));
  return [...roots].every((root) => isDevServerJob(recs.filter((r) => r.rootPid === root)));
}
