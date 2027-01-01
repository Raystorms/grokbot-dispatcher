import os from "node:os";
import { round1 } from "../usage/numbers.js";
import { probe } from "./probe.js";

/**
 * Bytes in use as macOS counts them (Activity Monitor's "Memory Used": app memory, wired and compressed), from
 * `vm_stat`; null when its output can't be read. `os.freemem()` there counts only the unused pages, so it would show
 * a healthy Mac as almost full.
 */
export function parseVmStat(text) {
  const pageSize = Number(/page size of (\d+) bytes/.exec(text)?.[1]);
  const pages = (name) => Number(new RegExp(`^${name}:\\s+(\\d+)\\.`, "m").exec(text)?.[1] ?? NaN);
  const used = pages("Anonymous pages") - pages("Pages purgeable") + pages("Pages wired down") + pages("Pages occupied by compressor");
  const bytes = used * pageSize;
  return Number.isFinite(bytes) && bytes > 0 ? bytes : null;
}

/** The free percentage `memory_pressure -Q` reports, or null. */
export function parseMemoryPressure(text) {
  const percent = /free percentage:\s*(\d+)%/.exec(text)?.[1];
  return percent === undefined ? null : Number(percent);
}

/** `{ totalBytes, usedBytes, freeBytes, usedPercent, pressureFreePercent? }`; `free` is what a program could still get. */
export async function readMemory(deps = {}) {
  const system = deps.os ?? os;
  const run = deps.probe ?? probe;
  const totalBytes = system.totalmem();
  let used = null;
  let pressure = null;
  if ((deps.platform ?? process.platform) === "darwin") {
    const [vmStat, memoryPressure] = await Promise.all([run("/usr/bin/vm_stat", []), run("/usr/bin/memory_pressure", ["-Q"])]);
    if (vmStat.ok) used = parseVmStat(vmStat.stdout);
    if (memoryPressure.ok) pressure = parseMemoryPressure(memoryPressure.stdout);
  }
  // Elsewhere (and when vm_stat can't be read) os.freemem() is the memory still available.
  const usedBytes = Math.min(totalBytes, used ?? totalBytes - system.freemem());
  return {
    totalBytes,
    usedBytes,
    freeBytes: totalBytes - usedBytes,
    usedPercent: totalBytes > 0 ? round1((usedBytes / totalBytes) * 100) : null,
    ...(pressure === null ? {} : { pressureFreePercent: pressure }),
  };
}
