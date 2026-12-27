import os from "node:os";
import { sleep } from "../timeouts.js";
import { clamp, round1 } from "../usage/numbers.js";

/** How far apart the two readings of the CPU counters are that the usage percent comes from. */
export const CPU_SAMPLE_MS = 200;

function ticks(cpus) {
  let idle = 0;
  let all = 0;
  for (const { times } of cpus) {
    idle += times.idle;
    all += times.user + times.nice + times.sys + times.idle + times.irq;
  }
  return { idle, all };
}

/** Busy share of all cores between two `os.cpus()` readings, in percent; null when no time passed on them. */
export function cpuUsagePercent(before, after) {
  const a = ticks(before);
  const b = ticks(after);
  const all = b.all - a.all;
  return all > 0 ? round1(clamp((1 - (b.idle - a.idle) / all) * 100, 0, 100)) : null;
}

/** `{ cores, usagePercent, loadAverage? }`: logical cores; the load average (1, 5, 15 min) is left out on Windows, which has none. */
export async function readCpu(deps = {}) {
  const system = deps.os ?? os;
  const before = system.cpus();
  await (deps.sleep ?? sleep)(CPU_SAMPLE_MS);
  const after = system.cpus();
  return {
    cores: after.length || (system.availableParallelism?.() ?? null),
    usagePercent: cpuUsagePercent(before, after),
    ...((deps.platform ?? process.platform) === "win32" ? {} : { loadAverage: system.loadavg().map((n) => Math.round(n * 100) / 100) }),
  };
}
