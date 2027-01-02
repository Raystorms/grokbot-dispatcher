// What a running job may take: its cores (lib/compute/cores.js), the cores running jobs reserved and leave unused
// (lib/compute/schedule.js), and the memory guard that stops the one job pushing the machine over (lib/compute/memory-guard.js).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { stopTreeFully } from "../lib/compute/child.js";
import { coresEnv, coresFor } from "../lib/compute/cores.js";
import { buildJob } from "../lib/compute/job.js";
import { kindsFor, queueConfig } from "../lib/compute/kinds.js";
import { readMachine } from "../lib/compute/machine.js";
import { guardMemory, jobToStop, parsePsMemory, parseTop, parseWindowsMemory, readProcesses, shortage, stoppedHint, stoppedText } from "../lib/compute/memory-guard.js";
import { withTurn } from "../lib/compute/queue.js";
import { runQueued } from "../lib/compute/run.js";
import { decide } from "../lib/compute/schedule.js";
import { readComputeQueue } from "../lib/state/compute-store.js";
import { alive } from "./helpers/process.js";
import { tempDir, tempHome } from "./helpers/temp.js";
import { runCli } from "./cli-env.js";

const GB = 1024 ** 3;
const MIN = 60_000;
const NOW = 1_000 * MIN;
const CONFIG = queueConfig();

describe("compute: the cores a job may use", () => {
  const job = { id: "a", cpu: 50, state: "waiting" };
  const quiet = { cpuPercent: 10 };

  it("is what it reserved beside other jobs, and what is idle too when it is alone", () => {
    assert.equal(coresFor(job, { jobs: [job, { id: "b", state: "running" }], machine: quiet }, 16), 8);
    assert.equal(coresFor(job, { jobs: [job, { id: "b", state: "waiting" }], machine: quiet }, 16), 8);
    assert.equal(coresFor(job, { jobs: [job], machine: quiet }, 16), 14);
    assert.equal(coresFor(job, { jobs: [job], machine: { cpuPercent: 90 } }, 16), 8, "never under what it reserved");
    assert.equal(coresFor(job, { jobs: [job], machine: null }, 16), 8);
  });

  it("leaves the owner their share, gives a benchmark all, and is never 0", () => {
    assert.equal(coresFor({ ...job, cpu: 25 }, { jobs: [job], machine: quiet, ownerPercent: 50 }, 16), 8);
    assert.equal(coresFor({ ...job, exclusive: true }, { jobs: [job], machine: quiet }, 16), 16);
    assert.equal(coresFor({ ...job, cpu: 1 }, { jobs: [job], machine: null }, 4), 1);
  });

  it("is told in the tools' own variables, and one the caller set stays (in any case, as on Windows)", () => {
    const env = coresEnv(6, { cargo_build_jobs: "2" });
    assert.equal(env.GROKBOT_DISPATCHER_COMPUTE_CORES, "6");
    assert.equal(env.VITEST_MAX_WORKERS, "6");
    assert.equal("CARGO_BUILD_JOBS" in env, false);
  });

  it("reaches the command of a real compute run", async () => {
    const home = tempHome("gd-cores-");
    // This machine may be busy while the tests run.
    writeFileSync(path.join(home, ".grokbot-dispatcher", "settings.json"), JSON.stringify({ compute: { watchMachine: false } }));
    const r = await runCli(["compute", "run", "--cpu", "1", "--", process.execPath, "-e", "console.log('cores', process.env.GROKBOT_DISPATCHER_COMPUTE_CORES, process.env.GOMAXPROCS)"], { home, env: { GOMAXPROCS: "3" } });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stderr, /^cores [1-9]\d* 3$/m);
  });
});

describe("compute: cores reserved and not used", () => {
  const KINDS = kindsFor();
  const job = (id, { started, ...rest }) => ({ id, label: id, kind: "build", ...KINDS.build, estimateMs: 30 * MIN, joinedAtMs: NOW - MIN, state: started === undefined ? "waiting" : "running", ...(started === undefined ? {} : { startedAtMs: NOW - started }), ...rest });
  const machine = (cpuRecent, over = {}) => ({ atMs: NOW, cpuPercent: 10, cpuRecent, ramTotalGb: 64, ramFreeGb: 50, gpuPercent: 0, ownerIdleMs: 600 * MIN, outside: {}, ...over });
  const why = (jobs, reading) => decide({ jobs, machine: reading, config: CONFIG, now: NOW }).get("next").blocks.map((b) => b.why);
  const jobs = [job("first", { started: 5 * MIN }), job("next", {})];
  const ago = (...samples) => samples.map(([ms, percent]) => [NOW - ms, percent]);

  it("start the next job once two readings show enough of them idle", () => {
    assert.deepEqual(why(jobs, machine(ago([5_000, 12], [1_000, 20]))), []);
    assert.deepEqual(why(jobs, machine(ago([1_000, 12]))), ["cpu"], "one reading may be a pause");
    assert.deepEqual(why(jobs, machine(ago([9_000, 60], [5_000, 12], [1_000, 12]))), ["cpu"], "the busiest counts");
    assert.deepEqual(why(jobs, machine(undefined)), ["cpu"]);
  });

  it("count only readings from after the running jobs got going", () => {
    const fresh = [job("first", { started: 12_000 }), job("next", {})];
    assert.deepEqual(why(fresh, machine(ago([8_000, 5], [5_000, 5]))), ["cpu"]);
    assert.deepEqual(why(fresh, machine(ago([1_500, 5], [500, 5]))), []);
  });

  it("are not taken past the share left to jobs while the owner is there", () => {
    const recent = ago([5_000, 5], [1_000, 5]);
    assert.deepEqual(why(jobs, machine(recent, { ownerIdleMs: 0 })), ["cpu"], "75% is over the owner's 50%");
    const small = [jobs[0], job("next", { cpu: 40 })];
    assert.deepEqual(why(small, machine(recent, { ownerIdleMs: 0 })), []);
  });

  it("keeps the readings of the last minute beside the smoothed one", async () => {
    const machineFile = path.join(tempDir("gd-recent-"), "compute-machine.json");
    let now = NOW;
    const read = (cpuPercent) => readMachine({ machineFile, now: () => now, takeReading: async () => ({ atMs: now, cpuPercent }) });
    await read(80);
    now += 20_000;
    const second = await read(20);
    assert.deepEqual([second.cpuPercent, second.cpuRecent.map(([, p]) => p)], [50, [80, 20]]);
    now += 50_000;
    assert.deepEqual((await read(30)).cpuRecent.map(([, p]) => p), [20, 30]);
  });
});

describe("compute: what processes take of the memory", () => {
  it("is read from top (footprint, GPU memory included), ps and the Windows counters", async () => {
    assert.deepEqual(parseTop("Processes: 2 total\nPID  PPID MEM\n10   1    673M+\n11   10   1.5G \n12   10   512K-\n").map((p) => [p.pid, p.ppid, p.bytes]), [[10, 1, 673 * 1024 ** 2], [11, 10, 1.5 * GB], [12, 10, 512 * 1024]]);
    assert.deepEqual(parsePsMemory("  10     1  2048\n"), [{ pid: 10, ppid: 1, bytes: 2048 * 1024, gpuBytes: 0 }]);
    assert.deepEqual(parseWindowsMemory("noise\r\nmem|10|1|4096|8192\r\n"), [{ pid: 10, ppid: 1, bytes: 4096, gpuBytes: 8192 }]);
    const calls = [];
    const processes = await readProcesses({ platform: "win32", env: { SystemRoot: "C:\\Windows" }, probe: async (file, args) => (calls.push([file, args]), { stdout: "mem|10|1|4096|8192\r\n" }) });
    assert.equal(processes.length, 1);
    assert.match(calls[0][0], /powershell/i);
  });

  it("is read for real on this system: this process is in it", async () => {
    const own = (await readProcesses()).find((p) => p.pid === process.pid);
    assert.ok(own.bytes > 1024 ** 2);
  });

  it("is short under the reserve, and on a card that is nearly full", () => {
    assert.equal(shortage({ memory: { totalBytes: 100 * GB, freeBytes: 11 * GB } }, 10), null);
    assert.deepEqual(shortage({ memory: { totalBytes: 100 * GB, freeBytes: 9 * GB } }, 10), { short: "ram", freeGb: 9 });
    assert.deepEqual(shortage({ memory: null, gpus: [{ memoryTotalMB: 10_240, memoryUsedMB: 10_000 }] }, 10), { short: "gpu", freeGb: 0.2, gpuTotalGb: 10 });
    assert.equal(shortage({ memory: null, gpus: [{ memoryTotalMB: null, memoryUsedMB: null }] }, 10), null);
  });

  const proc = (pid, ppid, gb, gpuGb = 0) => ({ pid, ppid, bytes: gb * GB, gpuBytes: gpuGb * GB });
  const running = (id, pid, ramGb, gpu = 0) => ({ id, state: "running", childPids: [pid], ramGb, gpu });

  it("is pinned on the job furthest over its need, its children counted", () => {
    const jobs = [running("big", 10, 32), running("over", 20, 4), running("bit-over", 30, 4)];
    const processes = [proc(10, 1, 30), proc(20, 1, 1), proc(21, 20, 5), proc(22, 21, 6), proc(30, 1, 6)];
    assert.deepEqual(jobToStop({ jobs, processes, short: "ram" }), { id: "over", memory: "ram", usedGb: 12, statedGb: 4 });
  });

  it("is nobody's fault in the queue when every job keeps to its need", () => {
    const processes = [proc(10, 1, 4.4), proc(99, 1, 60)];
    assert.equal(jobToStop({ jobs: [running("a", 10, 4)], processes, short: "ram" }), null);
    assert.equal(jobToStop({ jobs: [running("a", 10, 4)], processes: [], short: "ram" }), null);
  });

  it("counts a card's own memory against the part of the card the job asked for", () => {
    const jobs = [running("asked", 10, 4, 100), running("not", 20, 4, 25)];
    assert.deepEqual(jobToStop({ jobs, processes: [proc(10, 1, 1, 12), proc(20, 1, 1, 10)], short: "gpu", gpuTotalGb: 24 }), { id: "not", memory: "gpu", usedGb: 10, statedGb: 6 });
  });
});

describe("compute: the memory guard", () => {
  const short = { totalBytes: 64 * GB, freeBytes: 1 * GB };
  const plenty = { totalBytes: 64 * GB, freeBytes: 40 * GB };
  /** One queue, guards over its jobs `a` (over its need) and `b` (within it), and which pids were stopped. */
  function guards(readMemory, ids = ["a", "b"]) {
    const pids = { a: 10, b: 20 };
    const queue = { jobs: Object.fromEntries(ids.map((id) => [id, { id, state: "running", childPids: [pids[id]], ramGb: 4, gpu: 0 }])) };
    const stops = [];
    const deps = { platform: "darwin", guardPollMs: 1, readMemory, readProcesses: async () => [{ pid: 10, ppid: 1, bytes: 20 * GB, gpuBytes: 0 }, { pid: 20, ppid: 1, bytes: 4 * GB, gpuBytes: 0 }], stopTreeFully: async (pid) => void stops.push(pid) };
    return { stops, all: ids.map((id) => guardMemory({ id, pid: pids[id], reservePercent: 10, claimStop: (decideStop) => decideStop(queue) }, deps)) };
  }
  const settle = (ms = 60) => new Promise((r) => setTimeout(r, ms));

  it("stops only the job over its need, once, and says what it took", async () => {
    const { stops, all: [a, b] } = guards(async () => short);
    await settle();
    await Promise.all([a.end(), b.end()]);
    assert.deepEqual(stops, [10]);
    assert.deepEqual([a.stopped(), b.stopped()], [{ memory: "ram", usedGb: 20, statedGb: 4, freeGb: 1 }, null]);
    assert.match(stoppedText(a.stopped()), /running out of memory \(1 GB free\): it used 20 GB and had said it needs 4 GB/);
    assert.match(stoppedHint(a.stopped()), /--ram 24/);
  });

  it("lets a moment's peak pass, and a reading that fails", async () => {
    const readings = [short, plenty, short, null];
    const { stops, all: [a] } = guards(async () => (readings.length ? (readings.shift() ?? Promise.reject(new Error("no reading"))) : plenty), ["a"]);
    await settle();
    await a.end();
    assert.deepEqual([stops, a.stopped()], [[], null]);
  });

  it("reads the graphics card anew before it takes a shortage there for real", async () => {
    const card = (usedMB) => [{ memoryTotalMB: 10_240, memoryUsedMB: usedMB }];
    const run = async (cards) => {
      const stops = [];
      const queue = { jobs: { a: { id: "a", state: "running", childPids: [10], ramGb: 4, gpu: 25 } } };
      const deps = { platform: "win32", guardPollMs: 1, readMemory: async () => plenty, readGpu: async () => cards.shift() ?? card(1_000), readProcesses: async () => [{ pid: 10, ppid: 1, bytes: GB, gpuBytes: 9 * GB }], stopTreeFully: async (pid) => void stops.push(pid) };
      const guard = guardMemory({ id: "a", pid: 10, reservePercent: 10, claimStop: (d) => d(queue) }, deps);
      await settle();
      await guard.end();
      return stops;
    };
    assert.deepEqual(await run([card(10_200)]), [], "a moment's peak");
    assert.deepEqual(await run([card(10_200), card(10_200)]), [10]);
  });

  it("stops no second job while the first one's memory comes free", async () => {
    const queue = { memoryStopMs: NOW, jobs: { a: { id: "a", state: "running", childPids: [10], ramGb: 4, gpu: 0 } } };
    let now = NOW + 5_000;
    const stops = [];
    const deps = { platform: "darwin", now: () => now, guardPollMs: 1, readMemory: async () => short, readProcesses: async () => [{ pid: 10, ppid: 1, bytes: 20 * GB, gpuBytes: 0 }], stopTreeFully: async (pid) => void stops.push(pid) };
    const guard = guardMemory({ id: "a", pid: 10, reservePercent: 10, claimStop: (d) => d(queue) }, deps);
    await settle();
    assert.deepEqual(stops, []);
    now = NOW + 20_000;
    await settle();
    await guard.end();
    assert.deepEqual(stops, [10]);
  });

  /** A queue of its own on a machine whose readings are `memory`, with every process taking 20 GB. */
  const queueDeps = (memory) => ({
    computeFile: path.join(tempDir("gd-guard-"), "compute-queue.json"), env: {}, pollMs: 20, guardPollMs: 20, platform: "darwin",
    readMachine: async () => null, readMemory: async () => memory, lowerPriority: () => {},
    readProcesses: async () => (await readProcesses()).map((p) => ({ ...p, bytes: 20 * GB })),
  });
  const waiting = [process.execPath, "-e", "setInterval(() => {}, 1000)"];

  it("ends a real command with the reason, and the turn is free again", async () => {
    const deps = queueDeps(short);
    const r = await runQueued({ argv: waiting, cwd: tempDir("gd-guard-cwd-"), kind: "tests" }, { stdio: "ignore" }, deps).catch((e) => e);
    assert.equal(r.result?.ok, false, r.stack);
    assert.equal(r.result.memoryStopped.memory, "ram");
    const job = buildJob({ argv: ["next"], cwd: tempDir("gd-guard-cwd-"), kind: "tests" });
    assert.equal((await withTurn(job, async () => ({ ok: true }), { config: CONFIG }, deps)).result.ok, true);
  });

  it("still knows a job's process when the queue's file was busy as it started", async () => {
    const config = queueConfig({ watchMachine: false });
    const { computeFile, ...rest } = queueDeps(plenty);
    const job = buildJob({ argv: ["x"], cwd: tempDir("gd-guard-cwd-"), kind: "tests" });
    writeFileSync(computeFile, "{}");
    let busy = 0;
    const readJson = (file) => {
      if (busy-- > 0) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      return JSON.parse(readFileSync(file, "utf8"));
    };
    const deps = { ...rest, computeFile, heartbeatMs: 20, sleepSync: () => {}, readJson };
    await withTurn(job, async ({ started }) => {
      busy = 1_000;
      started(process.pid);
      busy = 0;
      await settle(200);
      assert.deepEqual(Object.values(readComputeQueue({ computeFile }).jobs).map((j) => j.childPids), [[process.pid]]);
      return { ok: true };
    }, { config }, deps);
  });

  it("stops what ignores being told to", { skip: process.platform === "win32" && "taskkill forces at once" }, async () => {
    const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); console.log('up')"], { stdio: ["ignore", "pipe", "ignore"] });
    await once(child.stdout, "data");
    const gone = once(child, "exit");
    await stopTreeFully(child.pid);
    await gone;
    assert.equal(alive(child.pid), false);
  });
});
