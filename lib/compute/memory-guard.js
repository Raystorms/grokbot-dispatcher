/**
 * Keeps the queue's running jobs from pushing the machine into swapping. Each job's `compute run` watches: free memory
 * every second or two (cheap), and only when it runs short what every process takes, GPU memory included. Then the one
 * job that is furthest over what it said it needs is stopped, by its own `compute run`. A job within its need is never
 * stopped: then something outside the queue is the cause.
 *
 * Memory is counted as what the process makes the machine hold, not its resident size, which leaves GPU memory out:
 * - macOS: the footprint (`top`'s MEM), where unified memory used by the GPU counts;
 * - Windows: private bytes plus the GPU's shared memory; its dedicated memory is counted on its own, against the card's;
 * - elsewhere: the resident size.
 */
import { execFile } from "node:child_process";
import { powershellPath, psArgs } from "../powershell-win.js";
import { readGpu } from "../stats/gpu.js";
import { readMemory } from "../stats/memory.js";
import { probe } from "../stats/probe.js";
import { round1 } from "../usage/numbers.js";
import { stopTreeFully } from "./child.js";

const GB = 1024 ** 3;
const LOOK_MS = 2_000;
/** nvidia-smi is a process of its own each time. */
const GPU_LOOK_MS = 10_000;
/** Short once may be a moment's peak: looked at again this soon before anything is stopped. */
const AGAIN_MS = 1_000;
/** After one job was stopped its memory takes a while to come free: no other goes meanwhile. */
const STOPPED_WAIT_MS = 15_000;
/** A machine short of memory is slow to answer. */
const PROCESSES_TIMEOUT_MS = 20_000;
/** A job this little over its need frees too little to help, and its need was a guess. */
const OVER_MIN_GB = 0.5;
const OVER_MIN_PART = 0.25;
/** A graphics card works well nearly full, so short starts later there. */
const GPU_RESERVE_PERCENT = 5;

const UNITS = { B: 1, K: 1024, M: 1024 ** 2, G: GB, T: 1024 * GB };

/** `top -l 1 -stats pid,ppid,mem` as `{ pid, ppid, bytes, gpuBytes }`. */
export const parseTop = (text) => [...text.matchAll(/^\s*(\d+)\s+(\d+)\s+([\d.]+)([BKMGT])[+-]?\s*$/gm)].map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), bytes: Number(m[3]) * UNITS[m[4]], gpuBytes: 0 }));

/** `ps -axo pid=,ppid=,rss=` (KB) as the same. */
export const parsePsMemory = (text) => [...text.matchAll(/^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/gm)].map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), bytes: Number(m[3]) * 1024, gpuBytes: 0 }));

/** The counter class's names are the same in every language of Windows, which Get-Counter's aren't. */
const WINDOWS_SCRIPT = `$ErrorActionPreference = 'SilentlyContinue'
$shared = @{}; $dedicated = @{}
Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUProcessMemory | ForEach-Object {
  if ($_.Name -match '^pid_(\\d+)_') { $id = [int]$matches[1]; $shared[$id] += [long]$_.SharedUsage; $dedicated[$id] += [long]$_.DedicatedUsage }
}
Get-CimInstance Win32_Process | ForEach-Object {
  $id = [int]$_.ProcessId
  'mem|{0}|{1}|{2}|{3}' -f $id, $_.ParentProcessId, ([long]$_.PrivatePageCount + [long]$shared[$id]), [long]$dedicated[$id]
}
`;

/** The script's lines as the same. */
export const parseWindowsMemory = (text) => [...text.matchAll(/^mem\|(\d+)\|(\d+)\|(\d+)\|(\d+)\s*$/gm)].map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), bytes: Number(m[3]), gpuBytes: Number(m[4]) }));

/** Every process with what it takes; none when that can't be read. */
export async function readProcesses(deps = {}) {
  const platform = deps.platform ?? process.platform;
  const run = deps.probe ?? ((file, args) => probe(file, args, { execFile: (f, a, o, done) => execFile(f, a, { ...o, timeout: PROCESSES_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 }, done) }));
  if (platform === "win32") return parseWindowsMemory((await run(powershellPath(deps.env ?? process.env), psArgs(WINDOWS_SCRIPT))).stdout);
  if (platform === "darwin") return parseTop((await run("/usr/bin/top", ["-l", "1", "-stats", "pid,ppid,mem"])).stdout);
  return parsePsMemory((await run("/bin/ps", ["-axo", "pid=,ppid=,rss="])).stdout);
}

/** What the processes started from `pids` take together, in GB. */
export function treeUse(pids, processes) {
  const byParent = Map.groupBy(processes, (p) => p.ppid);
  const own = new Map(processes.map((p) => [p.pid, p]));
  const seen = new Set(pids);
  for (const pid of seen) for (const child of byParent.get(pid) ?? []) seen.add(child.pid);
  const sum = (field) => [...seen].reduce((n, pid) => n + (own.get(pid)?.[field] ?? 0), 0) / GB;
  return { ramGb: sum("bytes"), gpuGb: sum("gpuBytes") };
}

/**
 * The job that pushes the machine over: of the running `jobs`, the one furthest over what it said it needs, or null when
 * none is. `short`: what ran out, `ram` or `gpu` (the card's own memory, of which a job's `gpu` percent is its part).
 * @returns {{ id: string, memory: "ram" | "gpu", usedGb: number, statedGb: number } | null}
 */
export function jobToStop({ jobs, processes, short, gpuTotalGb = 0 }) {
  let worst = null;
  for (const job of jobs) {
    if (job.state !== "running" || !job.childPids?.length) continue;
    const use = treeUse(job.childPids, processes);
    const [usedGb, statedGb] = short === "gpu" ? [use.gpuGb, (gpuTotalGb * job.gpu) / 100] : [use.ramGb, job.ramGb];
    const over = usedGb - statedGb;
    if (over < Math.max(OVER_MIN_GB, statedGb * OVER_MIN_PART)) continue;
    if (!worst || over > worst.over) worst = { id: job.id, memory: short, usedGb: round1(usedGb), statedGb: round1(statedGb), over };
  }
  if (!worst) return null;
  const { over: _over, ...job } = worst;
  return job;
}

/** What is short now: `{ short: "ram" | "gpu", freeGb, gpuTotalGb? }`, or null. */
export function shortage({ memory, gpus }, reservePercent) {
  if (memory && memory.freeBytes < (memory.totalBytes * reservePercent) / 100) return { short: "ram", freeGb: round1(memory.freeBytes / GB) };
  for (const g of gpus ?? []) {
    const freeMB = g.memoryTotalMB - g.memoryUsedMB;
    if (g.memoryTotalMB && Number.isFinite(freeMB) && freeMB < (g.memoryTotalMB * GPU_RESERVE_PERCENT) / 100) return { short: "gpu", freeGb: round1(freeMB / 1024), gpuTotalGb: g.memoryTotalMB / 1024 };
  }
  return null;
}

/**
 * Watch over a running job until `end()`.
 * @param {{ id: string, pid: number, reservePercent: number, claimStop: (decide: (queue: object) => object | null) => object | null }} job
 *   `claimStop`: runs `decide` with the queue locked, so the guards of two jobs never both stop theirs for one shortage
 * @returns {{ stopped: () => object | null, end: () => Promise<void> }} `stopped`: `{ memory, usedGb, statedGb, freeGb }`
 *   once this job was stopped
 */
export function guardMemory({ id, pid, reservePercent, claimStop }, deps = {}) {
  const now = deps.now ?? Date.now;
  let wake = () => {};
  const pause = (ms) => new Promise((resolve) => {
    const timer = setTimeout(resolve, deps.guardPollMs ?? ms);
    wake = () => {
      clearTimeout(timer);
      resolve();
    };
  });
  let ended = false;
  let stopped = null;
  let gpus = null;
  let gpuLookedMs = -Infinity;

  /** `confirm`: the last look found the card short, so it is read anew and not taken from that look. */
  const look = async (confirm) => {
    const memory = await (deps.readMemory ?? readMemory)(deps).catch(() => null);
    // Unified memory has no card of its own to look at.
    if ((deps.platform ?? process.platform) !== "darwin" && (confirm || now() - gpuLookedMs >= GPU_LOOK_MS)) {
      gpuLookedMs = now();
      gpus = await (deps.readGpu ?? readGpu)(deps).catch(() => null);
    }
    return shortage({ memory, gpus }, reservePercent);
  };

  async function watch() {
    let before = null;
    while (!ended) {
      const found = await look(before === "gpu");
      if (found && before === found.short && !ended) {
        const processes = await (deps.readProcesses ?? readProcesses)(deps).catch(() => []);
        const mine = claimStop((queue) => {
          if (ended || now() - (queue.memoryStopMs ?? -Infinity) < STOPPED_WAIT_MS) return null;
          const job = jobToStop({ jobs: Object.values(queue.jobs), processes, ...found });
          if (job?.id !== id) return null;
          queue.memoryStopMs = now();
          return job;
        });
        if (mine) {
          stopped = { memory: mine.memory, usedGb: mine.usedGb, statedGb: mine.statedGb, freeGb: found.freeGb };
          await (deps.stopTreeFully ?? stopTreeFully)(pid);
          return;
        }
      }
      before = found?.short ?? null;
      await pause(found ? AGAIN_MS : LOOK_MS);
    }
  }

  // A guard that fails must not take the job with it: it then runs unwatched, as before there was one.
  const done = watch().catch(() => {});
  return {
    stopped: () => stopped,
    async end() {
      ended = true;
      wake();
      // Only a stop under way is waited for, so the turn is given on once all of the job is gone.
      if (stopped) await done;
    },
  };
}

/** Why the job was stopped, for whoever started it. */
export const stoppedText = ({ memory, usedGb, statedGb, freeGb }) =>
  `The command was stopped because this machine was running out of ${memory === "gpu" ? "GPU memory" : "memory"} (${freeGb} GB free): it used ${usedGb} GB and had said it needs ${statedGb} GB`;
/** And what to do about it. */
export const stoppedHint = ({ memory, usedGb }) =>
  memory === "gpu"
    ? "Use less at a time (smaller batches or tiles), or say how much of the GPU it needs with --gpu <%>, so it waits until that is free."
    : `Use less at a time (smaller batches, fewer workers), or say what it needs with --ram ${Math.ceil(usedGb * 1.2)}, so it waits until that is free.`;
