/**
 * What the machine is doing right now, as the compute queue needs it: CPU, memory and GPU in use, how long the owner
 * hasn't touched it, and which one-per-device programs run on it. Readings are shared: every waiting job of the device
 * uses the last one (`compute-machine.json`) until it is READING_TTL_MS old, and one of them then takes the next, so ten
 * waiting jobs cost no more than one. A part that can't be read is null, and nothing is held for it.
 */
import { execFile } from "node:child_process";
import { readJsonSafe, updateJsonFile } from "../json-store.js";
import { computeMachinePath } from "../paths.js";
import { powershellPath, psArgs } from "../powershell-win.js";
import { readCpu } from "../stats/cpu.js";
import { readGpu } from "../stats/gpu.js";
import { readMemory } from "../stats/memory.js";
import { probe } from "../stats/probe.js";
import { sleep } from "../timeouts.js";
import { LOCKS } from "./kinds.js";

const GB = 1024 ** 3;
/** PowerShell takes about a second of CPU to answer, the POSIX tools a few ms. */
const ttlMs = (platform) => (platform === "win32" ? 20_000 : 5_000);
/** A reading another process is taking is left to it for this long, then taken again. */
const LEASE_MS = 30_000;
/** A reading this old still does while the next one is taken. */
const USABLE_MS = 2 * 60_000;
/** Compiling the idle-time reader on a cold, busy machine takes PowerShell several seconds. */
const PRESENCE_TIMEOUT_MS = 20_000;

/** `probe` with a longer timeout, for PowerShell. */
const slowProbe = (file, args) => probe(file, args, { execFile: (f, a, options, done) => execFile(f, a, { ...options, timeout: PRESENCE_TIMEOUT_MS }, done) });

/** Every program name a lock watches for outside the queue -> the lock. */
const WATCHED = new Map(Object.entries(LOCKS).flatMap(([lock, { outside }]) => outside.map((name) => [name.toLowerCase(), lock])));

/** How many of each lock's programs run, a program and the workers it started counted once: `{ "unity-editor": 1 }`. */
export function countWatched(processes) {
  const watched = processes.map((p) => ({ ...p, lock: WATCHED.get(p.name.replace(/^.*[\\/]/, "").replace(/\.exe$/i, "").toLowerCase()) })).filter((p) => p.lock);
  const pids = new Set(watched.map((p) => p.pid));
  const counts = {};
  for (const p of watched) if (!pids.has(p.ppid)) counts[p.lock] = (counts[p.lock] ?? 0) + 1;
  return counts;
}

/** `ps -axo pid=,ppid=,comm=` as processes (a name may hold spaces). */
export const parsePs = (text) => [...text.matchAll(/^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/gm)].map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), name: m[3] }));

/** The ms since the last key, click or move, from `ioreg`'s HIDIdleTime (ns), or null. */
export function parseHidIdle(text) {
  const ns = /"HIDIdleTime"\s*=\s*(\d+)/.exec(text)?.[1];
  return ns === undefined ? null : Math.round(Number(ns) / 1e6);
}

/** The busiest GPU `ioreg` lists (`"Device Utilization %"=19`), or null. */
export function parseMacGpu(text) {
  const all = [...text.matchAll(/"Device Utilization %"\s*=\s*(\d+)/g)].map((m) => Number(m[1]));
  return all.length ? Math.max(...all) : null;
}

/** GetLastInputInfo counts in the same 32-bit milliseconds as TickCount, so the unsigned difference survives its wrap. */
const WINDOWS_SCRIPT = `$ErrorActionPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class GdIdle {
  [StructLayout(LayoutKind.Sequential)] struct LII { public uint cbSize; public uint dwTime; }
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LII p);
  public static long Ms() {
    LII l = new LII(); l.cbSize = (uint)Marshal.SizeOf(l);
    if (!GetLastInputInfo(ref l)) return -1;
    return (long)unchecked((uint)Environment.TickCount - l.dwTime);
  }
}
'@
'idle|{0}' -f [GdIdle]::Ms()
Get-CimInstance Win32_Process -Filter "${[...WATCHED.keys()].map((n) => `Name='${n}.exe'`).join(" OR ")}" | ForEach-Object { 'proc|{0}|{1}|{2}' -f $_.ProcessId, $_.ParentProcessId, $_.Name }
`;

/** The script's lines as `{ ownerIdleMs, outside }`. */
export function parseWindowsPresence(text) {
  const idle = /^idle\|(\d+)\s*$/m.exec(text)?.[1];
  const processes = [...text.matchAll(/^proc\|(\d+)\|(\d+)\|(.+?)\s*$/gm)].map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), name: m[3] }));
  return { ownerIdleMs: idle === undefined ? null : Number(idle), outside: countWatched(processes) };
}

async function readPresence(platform, deps) {
  const run = deps.probe ?? probe;
  if (platform === "win32") {
    const r = await (deps.probe ?? slowProbe)(powershellPath(deps.env ?? process.env), psArgs(WINDOWS_SCRIPT));
    return parseWindowsPresence(r.stdout);
  }
  const [idle, ps] = await Promise.all([platform === "darwin" ? run("/usr/sbin/ioreg", ["-c", "IOHIDSystem", "-r", "-d", "1", "-k", "HIDIdleTime"]) : null, run("/bin/ps", ["-axo", "pid=,ppid=,comm="])]);
  return { ownerIdleMs: idle?.ok ? parseHidIdle(idle.stdout) : null, outside: ps.ok ? countWatched(parsePs(ps.stdout)) : {} };
}

/** `{ gpuPercent, gpuMemoryPercent }` of the busiest GPU; null what isn't known. */
async function readGpuUse(platform, deps) {
  const highest = (list) => (list.some(Number.isFinite) ? Math.max(...list.filter(Number.isFinite)) : null);
  if (platform === "darwin") {
    const r = await (deps.probe ?? probe)("/usr/sbin/ioreg", ["-r", "-d", "1", "-c", "IOAccelerator"]);
    return { gpuPercent: r.ok ? parseMacGpu(r.stdout) : null, gpuMemoryPercent: null };
  }
  const gpus = (await readGpu(deps)) ?? [];
  return { gpuPercent: highest(gpus.map((g) => g.utilizationPercent)), gpuMemoryPercent: highest(gpus.map((g) => (g.memoryTotalMB ? (g.memoryUsedMB / g.memoryTotalMB) * 100 : null))) };
}

const orNull = (promise) => promise.catch(() => null);

/** One reading, taken now. `deps` as lib/stats/ takes them (platform, env, os, sleep, probe), and `now`. */
export async function takeReading(deps = {}) {
  const platform = deps.platform ?? process.platform;
  // Alone and first: the other probes would count in its sample.
  const cpu = await orNull(readCpu(deps));
  const [memory, gpu, presence] = await Promise.all([orNull(readMemory(deps)), orNull(readGpuUse(platform, deps)), orNull(readPresence(platform, deps))]);
  return {
    atMs: (deps.now ?? Date.now)(),
    cpuPercent: cpu?.usagePercent ?? null,
    ramTotalGb: memory ? memory.totalBytes / GB : null,
    ramFreeGb: memory ? memory.freeBytes / GB : null,
    gpuPercent: gpu?.gpuPercent ?? null,
    gpuMemoryPercent: gpu?.gpuMemoryPercent ?? null,
    ownerIdleMs: presence?.ownerIdleMs ?? null,
    outside: presence?.outside ?? {},
  };
}

/** How far back `cpuRecent` goes. */
const CPU_RECENT_MS = 60_000;

/**
 * A CPU sample is a fifth of a second: half the last one is kept, so a moment's dip doesn't read as a free machine. The
 * samples of the last minute stay beside it, as `cpuRecent: [[atMs, percent]]`: whether running jobs leave cores unused
 * is judged by the busiest of them (lib/compute/schedule.js).
 */
function smoothed(last, next) {
  if (!Number.isFinite(next.cpuPercent)) return next;
  const cpuRecent = [...(last?.cpuRecent ?? []).filter(([at]) => next.atMs - at < CPU_RECENT_MS), [next.atMs, next.cpuPercent]];
  const both = last && Number.isFinite(last.cpuPercent) && next.atMs - last.atMs < 60_000;
  return { ...next, cpuRecent, ...(both ? { cpuPercent: (last.cpuPercent + next.cpuPercent) / 2 } : {}) };
}

/** The reading another process is taking: the last one while that still does, else the new one once it is there. */
async function othersReading(file, now, deps) {
  for (let waited = 0; ; waited += 250) {
    const reading = readJsonSafe(file, () => null)?.reading ?? null;
    if ((reading && now() - reading.atMs < USABLE_MS) || waited >= LEASE_MS) return reading;
    await (deps.sleep ?? sleep)(250);
  }
}

/**
 * The device's shared reading, taken anew when it is too old and nobody else is taking one. Never rejects: null when
 * there is none.
 */
export async function readMachine(deps = {}) {
  const file = deps.machineFile ?? computeMachinePath();
  const now = deps.now ?? Date.now;
  const isFresh = (data) => data?.reading && now() - data.reading.atMs < ttlMs(deps.platform ?? process.platform);
  const shared = readJsonSafe(file, () => null);
  if (isFresh(shared)) return shared.reading;
  try {
    const mine = updateJsonFile(file, (data) => {
      if (isFresh(data) || (data.takingSinceMs && now() - data.takingSinceMs < LEASE_MS)) return false;
      data.takingSinceMs = now();
      return true;
    }, { corrupt: () => ({}) });
    if (!mine) return await othersReading(file, now, deps);
    const reading = await (deps.takeReading ?? takeReading)(deps);
    return updateJsonFile(file, (data) => {
      data.reading = smoothed(data.reading, reading);
      delete data.takingSinceMs;
      return data.reading;
    }, { corrupt: () => ({}) });
  } catch {
    return shared?.reading ?? null;
  }
}
