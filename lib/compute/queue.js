/**
 * Waiting for a turn in the device's compute queue and holding it. Every job is its own process: it writes itself into
 * the shared file (lib/state/compute-store.js), looks there once a second whether it may start
 * (lib/compute/schedule.js decides, the same for everyone), and takes itself out when it is done. So there is no
 * service to keep running: a process that dies is noticed by the next one that looks.
 */
import { randomBytes } from "node:crypto";
import os from "node:os";
import { codedError } from "../coded-error.js";
import { envName, envValue } from "../env.js";
import { normalizePathForCompare } from "../fs-paths.js";
import { isPidAlive, killOnProcessExit } from "../process-util.js";
import { readComputeQueue, recordFinished, updateComputeQueue } from "../state/compute-store.js";
import { sleep } from "../timeouts.js";
import { stopTree } from "./child.js";
import { readMachine } from "./machine.js";
import { coresEnv, coresFor } from "./cores.js";
import { guardMemory } from "./memory-guard.js";
import { decide, explain, fresh, heldByLoad, isLong, isQuiet, ownerActive } from "./schedule.js";

const POLL_MS = 1_000;
const HEARTBEAT_MS = 20_000;
/** A live pid whose job hasn't been heard from this long is another program's: the pid was used again. */
const SILENT_MS = 90_000;
/** A machine that slept wakes to old heartbeats everywhere: silence counts only once this process has looked this long without a gap. */
const WATCHED_MS = 60_000;
/** How long a waiting job whose process went away keeps its place for the same command. */
const PLACE_KEPT_MS = 15 * 60_000;
/** A job whose own `compute run` was killed counts until its command and what that started end, this long at most. */
const ORPHAN_MAX_MS = 24 * 3600_000;
/** Waiting longer than this means something is wrong (an editor left open for days). */
export const MAX_WAIT_MS = 240 * 60_000;
/** What a waiting job waits for is said when it changes, and again after this long. */
const REPEAT_MS = 10 * 60_000;

/** Set in the environment of a job's command, so what it starts with `compute run` runs inside its turn. */
export const JOB_ENV = envName("COMPUTE_JOB");

/**
 * Take out the jobs that are over and mark the waiting ones whose process went away (`left`); whether anything changed.
 * `canJudgeSilence`: whether old heartbeats mean anything yet (WATCHED_MS).
 */
export function prune(queue, { now, canJudgeSilence = false, pidAlive = isPidAlive }) {
  let changed = false;
  const drop = (id) => {
    delete queue.jobs[id];
    changed = true;
  };
  for (const [id, job] of Object.entries(queue.jobs)) {
    if (job.state === "left") {
      if (now - job.leftAtMs > PLACE_KEPT_MS) drop(id);
      continue;
    }
    const silent = canJudgeSilence && now - job.heartbeatMs > SILENT_MS;
    if (pidAlive(job.pid) && !silent) continue;
    if (job.state === "waiting") {
      queue.jobs[id] = { ...job, state: "left", leftAtMs: job.heartbeatMs };
      changed = true;
    } else if (!((job.childPids ?? []).some((pid) => pidAlive(pid)) && now - job.startedAtMs < ORPHAN_MAX_MS)) drop(id);
  }
  return changed;
}

/** A queued command runs below normal priority, so the owner's programs go first. What it starts inherits that. */
function lowerPriority(pid) {
  try {
    os.setPriority(pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {
    /* over already, or not allowed here: it runs at normal priority */
  }
}

/** One job's place in the queue, from joining to leaving. `deps`: now, sleep, readMachine, pidAlive, computeFile, … */
class Place {
  constructor(job, config, deps) {
    this.job = job;
    this.config = config;
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.enteredMs = this.now();
    this.watchingSinceMs = this.enteredMs;
    this.lastLookMs = this.enteredMs;
  }

  look() {
    const now = this.now();
    if (now - this.lastLookMs > WATCHED_MS / 2) this.watchingSinceMs = now;
    this.lastLookMs = now;
    return { now, canJudgeSilence: now - this.watchingSinceMs >= WATCHED_MS, pidAlive: this.deps.pidAlive };
  }

  update(fn) {
    return updateComputeQueue((queue) => {
      prune(queue, this.look());
      return fn(queue);
    }, this.deps);
  }

  /** This job's record with `change`, put back when something took it out (another process judged it gone, a damaged file). */
  save(queue, change = {}) {
    this.job = { ...this.job, ...change, heartbeatMs: this.now() };
    queue.jobs[this.job.id] = this.job;
  }

  join() {
    this.update((queue) => {
      const left = Object.values(queue.jobs).find((j) => j.state === "left" && j.key === this.job.key && j.cwd === this.job.cwd);
      if (left) delete queue.jobs[left.id];
      // How long the machine was busy counts on, but not how long a benchmark looked for a quiet one: it may be quiet now.
      this.save(queue, left ? { joinedAtMs: left.joinedAtMs, ...(this.job.exclusive ? {} : { loadSinceMs: left.loadSinceMs ?? null }) } : {});
    });
  }

  /** The verdict on this job in `queue`, where another process may have marked it as gone (this one was suspended a while). */
  judge(queue, machine) {
    if (queue.jobs[this.job.id]?.state !== this.job.state) queue.jobs[this.job.id] = this.job;
    const ctx = { jobs: Object.values(queue.jobs), machine, config: this.config, now: this.now() };
    return { ctx, verdict: decide(ctx).get(this.job.id) };
  }

  /** Start if it is still this job's turn once the file is ours: two that saw the same free place can't both take it. */
  tryStart(machine) {
    return this.update((queue) => {
      const { ctx, verdict } = this.judge(queue, machine);
      if (!verdict.start) return false;
      this.startedQuiet = isQuiet(ctx);
      const ownerPercent = ownerActive(ctx) && !this.job.ignoreOwner ? this.config.owner.longCpuPercent : null;
      const cores = coresFor(this.job, { jobs: ctx.jobs, machine: fresh(ctx), ownerPercent });
      this.save(queue, { state: "running", startedAtMs: this.now(), cores });
      return true;
    });
  }

  beat(change) {
    if (this.over) return;
    // Kept here first: when the file is busy, the next beat writes it.
    this.job = { ...this.job, ...change };
    try {
      this.update((queue) => this.save(queue));
    } catch {
      /* the file is busy: the next beat is soon */
    }
  }

  /** Watches what the command at `pid` takes of the memory, or null on a device set not to look at the machine. */
  guard(pid) {
    const { watchMachine, memoryReservePercent: reservePercent } = this.config;
    if (!watchMachine || !reservePercent) return null;
    const claimStop = (decideStop) => {
      try {
        return this.update(decideStop);
      } catch {
        return null; // the file is busy: the next look is soon
      }
    };
    return guardMemory({ id: this.job.id, pid, reservePercent, claimStop }, this.deps);
  }

  leave() {
    try {
      this.update((queue) => {
        this.save(queue, { state: "left", leftAtMs: this.now() });
      });
    } catch {
      /* its pid is gone in a moment, which says the same */
    }
  }

  /** In this call alone: what a limit on waiting counts. */
  get waitedHereMs() {
    return this.job.startedAtMs - this.enteredMs;
  }

  /** From when it first asked for its turn, an earlier try whose place it took over included. */
  get waitedMs() {
    return this.job.startedAtMs - this.job.joinedAtMs;
  }

  finish({ ok, ranMs }) {
    this.over = true;
    try {
      this.update((queue) => {
        delete queue.jobs[this.job.id];
        const long = Math.max(this.job.estimateMs, ranMs) > this.config.shortMs;
        recordFinished(queue, { key: this.job.key, kind: this.job.kind, long, waitedMs: this.waitedMs, ranMs, ok, atMs: this.now() });
      });
    } catch {
      /* the command's own result matters more; the job goes when this process does */
    }
  }
}

/**
 * Says what the job waits for when that changes: `onWait({ position, waiting, reasons })`. Other jobs coming and going
 * around the one in its way are no news: a thread reads every line of this.
 */
function waitReporter(onWait) {
  let last = null;
  let saidMs = 0;
  return ({ ctx, verdict }) => {
    const what = JSON.stringify(verdict.blocks.map((b) => [b.why, b.lock, b.by?.[0]]));
    if (what === last && ctx.now - saidMs < REPEAT_MS) return;
    last = what;
    saidMs = ctx.now;
    onWait?.({ position: verdict.position, waiting: ctx.jobs.filter((j) => j.state === "waiting").length, reasons: explain(verdict.blocks, ctx) });
  };
}

/** The machine's last reading, or null on a device set not to look at it. */
export const machineFor = async (config, deps) => (config.watchMachine ? (deps.readMachine ?? readMachine)(deps) : null);

async function waitForTurn(place, { maxWaitMs, onWait }) {
  const { deps } = place;
  const report = waitReporter(onWait);
  for (;;) {
    const machine = await machineFor(place.config, deps);
    const queue = readComputeQueue(deps);
    const stale = prune(queue, place.look());
    const seen = place.judge(queue, machine);
    if (seen.verdict.start && place.tryStart(machine)) return machine;
    if (!seen.verdict.start) {
      report(seen);
      if (place.now() - place.enteredMs >= maxWaitMs) {
        place.leave();
        const reasons = explain(seen.verdict.blocks, seen.ctx);
        throw codedError(`Still waiting for the compute queue after ${Math.round(maxWaitMs / 60_000)} min: ${reasons.join("; ")}`, "compute-wait-timeout", {
          hint: `Run the same command again within ${PLACE_KEPT_MS / 60_000} min to keep its place in the queue.`,
          details: { position: seen.verdict.position, waitingFor: reasons },
        });
      }
      const held = heldByLoad(seen.verdict.blocks);
      if (held !== Boolean(place.job.loadSinceMs)) place.beat({ loadSinceMs: held ? place.now() : null });
      else if (stale || place.now() - place.job.heartbeatMs >= HEARTBEAT_MS) place.beat();
    }
    await (deps.sleep ?? sleep)(deps.pollMs ?? POLL_MS);
  }
}

/** Whether this process runs inside a job that has its turn (a command of it started another `compute run`). */
function insideJob(deps) {
  const id = envValue("COMPUTE_JOB", deps.env ?? process.env);
  return Boolean(id) && readComputeQueue(deps).jobs[id]?.state === "running";
}

/** What a benchmark's result says about the machine it ran on: whether it was quiet, and who used it meanwhile. */
async function disturbance(place, ranMs) {
  const machine = await machineFor(place.config, place.deps);
  const disturbedBy = [];
  if (!place.startedQuiet) disturbedBy.push("programs outside the queue were busy when it started");
  const idle = machine?.ownerIdleMs;
  if (Number.isFinite(idle) && idle < ranMs) disturbedBy.push("the owner used the machine while it ran");
  return disturbedBy.length ? { disturbedBy } : {};
}

/**
 * Wait for `job`'s turn, run `work({ env, started, memoryStop })` and give the turn up when it ends, however it ends.
 * `work` resolves to `{ ok, … }` (its duration is remembered when `ok`, unless `instead` says it ran nothing), calls
 * `started(pid)` with the process it starts and gives it `env`; `memoryStop()` says, once that ended, whether it was
 * stopped for the memory it took (lib/compute/memory-guard.js).
 * @param {object} job from buildJob (lib/compute/job.js)
 * @param {{ config: object, maxWaitMs?: number, onWait?: Function }} opts `config` from queueConfig; `maxWaitMs`:
 *   give up after this long (code `compute-wait-timeout`, the place kept a while)
 * @returns {Promise<{ result: object, waitedMs: number, waitedHereMs: number, ranMs: number, nested?: true, disturbedBy?: string[] }>}
 *   `waitedMs` counts from when the job first asked, an earlier try whose place it took over included
 */
export async function withTurn(job, work, { config, maxWaitMs = MAX_WAIT_MS, onWait }, deps = {}) {
  const now = deps.now ?? Date.now;
  const timed = async (fn) => {
    const from = now();
    return { result: await fn(), ranMs: now() - from };
  };
  const onExit = deps.onExit ?? killOnProcessExit;
  let command = null;
  if (!config.enabled || insideJob(deps)) {
    const stopWatching = onExit(() => command && stopTree(command));
    try {
      return { ...(await timed(() => work({ env: {}, started: (pid) => (command = pid), memoryStop: () => null }))), waitedMs: 0, waitedHereMs: 0, ...(config.enabled ? { nested: true } : {}) };
    } finally {
      stopWatching();
    }
  }

  const place = new Place({ ...job, id: `job_${randomBytes(6).toString("hex")}`, state: "waiting", pid: process.pid, joinedAtMs: now() }, config, deps);
  const stopWatching = onExit(() => {
    if (place.job.state === "waiting") place.leave();
    // A killed `compute run` takes its command along, and the job counts until all of it is gone (an editor takes a while).
    else if (command && !place.over) place.beat({ childPids: stopTree(command) });
  });
  let heartbeat;
  let guard = null;
  try {
    place.join();
    await waitForTurn(place, { maxWaitMs, onWait });
    heartbeat = setInterval(() => place.beat(), deps.heartbeatMs ?? HEARTBEAT_MS);
    const started = (pid) => {
      if (!job.exclusive) (deps.lowerPriority ?? lowerPriority)(pid);
      command = pid;
      place.beat({ childPids: [pid] });
      guard = place.guard(pid);
    };
    let done = { result: null, ranMs: 0 };
    try {
      const env = { [JOB_ENV]: place.job.id, ...coresEnv(place.job.cores, deps.env) };
      done = await timed(() => work({ env, started, memoryStop: () => guard?.stopped() ?? null }));
    } finally {
      await guard?.end();
      // Before the job is taken out: a beat after that would put it back.
      clearInterval(heartbeat);
      place.finish({ ok: Boolean(done.result?.ok && !done.result.instead), ranMs: done.ranMs });
    }
    return { ...done, waitedMs: place.waitedMs, waitedHereMs: place.waitedHereMs, ...(job.exclusive ? await disturbance(place, done.ranMs) : {}) };
  } finally {
    clearInterval(heartbeat);
    stopWatching();
  }
}

/** The jobs running in the checkout at `root`. */
export function jobsRunningIn(root, deps = {}) {
  const queue = readComputeQueue(deps);
  prune(queue, { now: (deps.now ?? Date.now)(), pidAlive: deps.pidAlive });
  const top = normalizePathForCompare(root);
  return Object.values(queue.jobs).filter((j) => j.state === "running" && `${normalizePathForCompare(j.cwd)}/`.startsWith(`${top}/`));
}

/** The queue as `compute status` shows it: what runs, what waits and for what, and how long jobs waited lately. */
export function queueStatus({ machine, config }, deps = {}) {
  const now = (deps.now ?? Date.now)();
  const queue = readComputeQueue(deps);
  prune(queue, { now, pidAlive: deps.pidAlive });
  const ctx = { jobs: Object.values(queue.jobs).filter((j) => j.state !== "left"), machine, config, now };
  const verdicts = decide(ctx);
  const about = (j) => ({
    id: j.id,
    kind: j.kind,
    label: j.label,
    length: isLong(j, ctx) ? "long" : "short",
    expectedMinutes: Math.round(j.estimateMs / 6_000) / 10,
    pid: j.pid,
    cwd: j.cwd,
    ...(j.thread ? { thread: j.thread } : {}),
  });
  const waits = (long) => {
    const ms = queue.recent.filter((r) => Boolean(r.long) === long && Number.isFinite(r.waitedMs)).map((r) => r.waitedMs).sort((a, b) => a - b);
    return { jobs: ms.length, medianWaitSeconds: ms.length ? Math.round(ms[Math.floor((ms.length - 1) / 2)] / 1000) : null, longestWaitSeconds: ms.length ? Math.round(ms.at(-1) / 1000) : null };
  };
  return {
    running: ctx.jobs.filter((j) => j.state === "running").map((j) => ({ ...about(j), ...(j.cores ? { cores: j.cores } : {}), runningSeconds: Math.round((now - j.startedAtMs) / 1000) })),
    waiting: [...verdicts].map(([id, v]) => {
      const j = queue.jobs[id];
      return { position: v.position, ...about(j), waitedSeconds: Math.round((now - j.joinedAtMs) / 1000), waitingFor: explain(v.blocks, ctx) };
    }),
    recent: { short: waits(false), long: waits(true) },
    ownerActive: ownerActive(ctx),
  };
}
