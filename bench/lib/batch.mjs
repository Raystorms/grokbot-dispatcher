import path from "node:path";
import { buildJob } from "../../lib/compute/job.js";
import { queueConfig } from "../../lib/compute/kinds.js";
import { withTurn } from "../../lib/compute/queue.js";
import { computeSettings } from "../../lib/state/settings.js";
import { cleanEnv, run } from "./proc.mjs";
import { BENCH } from "./suite.mjs";

/** Submit both months together on either side. A shared report output reservation keeps even repeat (short)
 * jobs contending. Record actual starts and waits, so a disabled or bypassed queue can't look like a win. */
export async function runBatch({ id, batch }, side, cwd, { settings = computeSettings(), deps = {} } = {}) {
  if (!batch) return null;
  const start = Date.now();
  const queued = side === "harness";
  const config = queueConfig(settings);
  const month = async (key) => {
    const argv = [process.execPath, path.join(BENCH, "tasks", id, "batch.mjs"), key];
    let blocked = false;
    const work = async ({ env = {}, started } = {}) => {
      const from = Date.now() - start;
      const result = await run(argv[0], argv.slice(1), { cwd, env: { ...cleanEnv(), ...env, BENCH_REPO: cwd }, started, timeoutMs: 60_000 });
      return { ok: result.code === 0 && !result.timedOut, from, to: Date.now() - start };
    };
    if (!queued) return { ...await work(), waitedMs: 0 };
    const job = buildJob({ argv, cwd, kind: "tests", output: "reports", label: `Sales report ${key}` }, settings, deps);
    const outputLock = job.locks.find((lock) => lock.startsWith("output:"));
    const onWait = ({ reasons }) => {
      blocked ||= reasons.some((reason) => reason.startsWith(outputLock));
    };
    const turn = await withTurn(job, work, { config, maxWaitMs: 60_000, onWait }, deps);
    return { ...turn.result, waitedMs: turn.waitedHereMs, blocked };
  };
  const results = await Promise.allSettled(["03", "05"].map(month));
  const jobs = results.map((r) => r.status === "fulfilled" ? r.value : { ok: false, error: r.reason?.code ?? "job-failed" });
  const overlapMs = jobs.every((j) => j.to != null) ? Math.max(0, Math.min(...jobs.map((j) => j.to)) - Math.max(...jobs.map((j) => j.from))) : null;
  const contended = queued && jobs.some((j) => j.blocked) && overlapMs === 0;
  return { jobs, ms: Date.now() - start, overlapMs, contended, passed: jobs.every((j) => j.ok) && (!queued || contended) };
}
