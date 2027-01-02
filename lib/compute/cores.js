import os from "node:os";
import { envName } from "../env.js";
import { clamp } from "../usage/numbers.js";

/**
 * How many cores a job's command may use, and telling it: in `GROKBOT_DISPATCHER_COMPUTE_CORES`, and in the variables
 * build tools, test runners and maths libraries read their worker count from, so each doesn't start one per core of the
 * whole machine beside the others.
 */

/** Tools' own variables for "this many at once". One the caller set stays as it is. */
const TOOL_VARS = ["CARGO_BUILD_JOBS", "CMAKE_BUILD_PARALLEL_LEVEL", "GOMAXPROCS", "OMP_NUM_THREADS", "PYTEST_XDIST_AUTO_NUM_WORKERS", "RAYON_NUM_THREADS", "VITEST_MAX_WORKERS"];

/**
 * The cores for `job` as it starts: what it reserved (`cpu` percent), and while nothing else of the queue runs or waits,
 * every core that is idle too (within the long jobs' share while the owner is there). A benchmark gets them all.
 * @param {object} job
 * @param {{ jobs: object[], machine?: object | null, ownerPercent?: number | null }} ctx `machine` a reading that still
 *   counts; `ownerPercent`: the share of the CPU left to jobs while the owner is at the machine
 */
export function coresFor(job, { jobs, machine, ownerPercent = null }, total = os.availableParallelism()) {
  if (job.exclusive) return total;
  const reserved = clamp(Math.round((total * job.cpu) / 100), 1, total);
  const others = jobs.some((j) => j.id !== job.id && (j.state === "running" || j.state === "waiting"));
  if (others || !Number.isFinite(machine?.cpuPercent)) return reserved;
  const idle = Math.floor((total * Math.min(100 - machine.cpuPercent, ownerPercent ?? 100)) / 100);
  return clamp(idle, reserved, total);
}

/** The variables that tell a command its `cores`; `env`: what it has already. */
export function coresEnv(cores, env = process.env) {
  const set = new Set(Object.keys(env).map((k) => k.toUpperCase()));
  return Object.fromEntries([envName("COMPUTE_CORES"), ...TOOL_VARS.filter((v) => !set.has(v))].map((v) => [v, String(cores)]));
}
