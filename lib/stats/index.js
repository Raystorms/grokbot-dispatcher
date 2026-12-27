/**
 * The machine's health for `stats`: uptime, CPU, memory, disks, GPU and battery, read with Node's own calls and the
 * system's own tools. Every part stands alone: one that can't be read is null (disks: an empty list), and the rest is
 * still reported. `deps` replace the system for tests: platform, env, os, sleep, probe, statfs, readFile, readdir.
 */
import os from "node:os";
import { readBattery } from "./battery.js";
import { readCpu } from "./cpu.js";
import { readDisks } from "./disks.js";
import { readGpu } from "./gpu.js";
import { readMemory } from "./memory.js";
import { readWindows } from "./windows.js";

const orElse = (read, fallback = null) =>
  Promise.resolve()
    .then(read)
    .catch(() => fallback);

export async function machineStats(deps = {}) {
  const platform = deps.platform ?? process.platform;
  const system = deps.os ?? os;
  const [hostname, uptime] = await Promise.all([orElse(() => system.hostname()), orElse(() => system.uptime())]);
  // Alone and first: the probes below would count in its sample.
  const cpu = await orElse(() => readCpu(deps));
  // Windows gives both from one PowerShell run.
  const drivesAndBattery =
    platform === "win32"
      ? orElse(() => readWindows(deps), { disks: [], battery: null })
      : Promise.all([orElse(() => readDisks(deps), []), orElse(() => readBattery(deps))]).then(([disks, battery]) => ({ disks, battery }));
  const [memory, gpu, { disks, battery }] = await Promise.all([orElse(() => readMemory(deps)), orElse(() => readGpu(deps)), drivesAndBattery]);
  return { hostname, platform, uptimeSeconds: uptime === null ? null : Math.round(uptime), cpu, memory, disks, gpu, battery };
}
