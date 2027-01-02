/**
 * Who in the compute queue may start now. Pure: the jobs, the machine's last reading, the settings and the time go in,
 * a verdict for each waiting job comes out; lib/compute/queue.js reads, records and starts.
 *
 * - Order: by when a job joined plus how long it should take. A short job so goes ahead of a long one that joined
 *   before it, and a long one is passed only by jobs that joined within about its own length of it: none waits forever.
 * - Long jobs share part of the CPU and short ones may always use the rest, so a short job waits for other short jobs
 *   at most, unless it needs the very thing a long one holds (the GPU, the one Unity editor, memory).
 * - What a job asks of the CPU is a guess: when the running ones were seen to leave enough of it unused, the next starts.
 * - The first job in order that the running ones keep out gets the next free place: jobs behind it start meanwhile only
 *   when they don't delay it. That is what lets a benchmark, which needs the machine empty, get its turn.
 * - A job held by something outside the queue (the owner, another program) keeps no place for itself: the rest go on.
 */

/** What programs outside the queue take of the machine, as a reason to wait. */
const LOAD = new Set(["ram-busy", "cpu-busy", "gpu-busy"]);
/**
 * Load is waited out this long at most, as it may never go (little memory to begin with, an owner's program that is
 * always busy): then the job starts as soon as no long job of the queue adds to it.
 */
export const LOAD_WAIT_MS = 10 * 60_000;

/** Memory the queue's jobs may take together, and the long ones of it, so a short one finds some. */
const RAM_PERCENT = 90;
const LONG_RAM_PERCENT = 70;
/** A job's memory shows in a reading only once it has run for about this long; until then it is counted as it asked. */
const RAMP_MS = 60_000;
/** A reading older than this says nothing about now. */
const READING_MAX_AGE_MS = 2 * 60_000;
/**
 * A benchmark starts on a machine this quiet. With nothing of the queue running it waits QUIET_WAIT_MS at most for that,
 * as nothing else starts meanwhile, and then runs anyway (its result says the machine wasn't quiet).
 */
const QUIET_PERCENT = 30;
export const QUIET_WAIT_MS = 3 * 60_000;

/** A job's load shows this long after it started; before that its CPU counts as it asked. */
const CPU_RAMP_MS = 10_000;
/** One sample could be a pause between two steps of a build. */
const CPU_SAMPLES_MIN = 2;

const sum = (jobs, field) => jobs.reduce((n, j) => n + (Number(j[field]) || 0), 0);

/** Whether a job counts as long: expected to be, or running longer than a short one does. */
export const isLong = (job, { now, config }) => Math.max(job.estimateMs, job.state === "running" ? now - job.startedAtMs : 0) > config.shortMs;

/** The waiting jobs in the order they are considered. */
export const inOrder = (jobs) =>
  jobs
    .filter((j) => j.state === "waiting")
    .sort((a, b) => a.joinedAtMs + a.estimateMs - (b.joinedAtMs + b.estimateMs) || a.joinedAtMs - b.joinedAtMs || String(a.id).localeCompare(String(b.id)));

/** When a running job should be done; one past its estimate is given a quarter of what it has taken so far. */
export function expectedEnd(job, now) {
  const end = job.startedAtMs + job.estimateMs;
  return end > now ? end : now + Math.max(30_000, (now - job.startedAtMs) / 4);
}

/** The last reading, or null when it is too old to say anything. */
export const fresh = ({ machine, now }) => (machine && now - machine.atMs <= READING_MAX_AGE_MS ? machine : null);

/** Whether the owner is at the machine (never when that can't be told). */
export function ownerActive(ctx) {
  const idle = fresh(ctx)?.ownerIdleMs;
  return Boolean(ctx.config.owner) && Number.isFinite(idle) && idle < ctx.config.owner.idleMs;
}

/** Whether the running jobs leave `job`'s CPU unused, by the busiest sample since the last of them got going. */
function cpuUnused(job, running, limit, ctx) {
  const since = Math.max(...running.map((j) => j.startedAtMs)) + CPU_RAMP_MS;
  const seen = (fresh(ctx)?.cpuRecent ?? []).filter(([at]) => at >= since).map(([, percent]) => percent);
  return seen.length >= CPU_SAMPLES_MIN && Math.max(...seen) + job.cpu <= limit;
}

/** What among the jobs in `running` keeps `job` out: `[{ why, by, lock? }]`, `by` the ids in its way. */
function queueBlocks(job, running, ctx) {
  if (!running.length) return [];
  const { config } = ctx;
  const ids = (jobs) => jobs.map((j) => j.id);
  const alone = running.filter((j) => j.exclusive);
  if (alone.length) return [{ why: "benchmark", by: ids(alone) }];
  if (job.exclusive) return [{ why: "exclusive", by: ids(running) }];
  const blocks = [];
  for (const lock of job.locks) {
    const holders = running.filter((j) => j.locks.includes(lock));
    if (holders.length >= (config.limits[lock] ?? 1)) blocks.push({ why: "lock", lock, by: ids(holders) });
  }
  const gpu = running.filter((j) => j.gpu > 0);
  if (job.gpu > 0 && gpu.length && sum(gpu, "gpu") + job.gpu > 100) blocks.push({ why: "gpu", by: ids(gpu) });

  const long = isLong(job, ctx);
  const peers = running.filter((j) => isLong(j, ctx) === long);
  const totalGb = fresh(ctx)?.ramTotalGb;
  if (totalGb) {
    const over = (jobs, percent) => jobs.length > 0 && sum(jobs, "ramGb") + job.ramGb > (totalGb * percent) / 100;
    if (long && over(peers, LONG_RAM_PERCENT)) blocks.push({ why: "ram", by: ids(peers) });
    else if (over(running, RAM_PERCENT)) blocks.push({ why: "ram", by: ids(running) });
  }
  if (long) {
    const shared = ownerActive(ctx) && !job.ignoreOwner;
    const share = shared ? config.owner.longCpuPercent : config.longCpuPercent;
    if (peers.length && sum(peers, "cpu") + job.cpu > share && !cpuUnused(job, running, shared ? share : 100, ctx)) blocks.push({ why: "cpu", by: ids(peers) });
  } else if (peers.length >= config.shortLane && sum(running, "cpu") + job.cpu > 100 && !cpuUnused(job, running, 100, ctx)) blocks.push({ why: "cpu", by: ids(peers) });
  return blocks;
}

/** GPU work the owner would feel however short it is; lighter use of it only when it goes on for long. */
const HEAVY_GPU_PERCENT = 50;

/** What the owner's presence keeps waiting: benchmarks, and GPU work (low priority doesn't help there) for a while. */
function ownerBlocks(job, running, ctx) {
  if (job.ignoreOwner || !ownerActive(ctx)) return [];
  if (job.exclusive) return [{ why: "owner" }];
  if (job.gpu < HEAVY_GPU_PERCENT && !(job.gpu > 0 && isLong(job, ctx))) return [];
  const heldEnough = ctx.now - job.joinedAtMs >= ctx.config.owner.holdMs;
  return heldEnough && !running.some((j) => j.gpu > 0) ? [] : [{ why: "owner" }];
}

const atLeast = (percent, limit) => Number.isFinite(percent) && percent >= limit;

/** Whether the machine is quiet enough to time something on (also when that can't be told). */
export function isQuiet(ctx) {
  const machine = fresh(ctx);
  return !machine || (!atLeast(machine.cpuPercent, QUIET_PERCENT) && !atLeast(machine.gpuPercent, QUIET_PERCENT));
}

/** Whether `job` has been held by the machine's load (`loadSinceMs`) for `ms`. */
const waitedOut = (job, ms, { now }) => Boolean(job.loadSinceMs) && now - job.loadSinceMs >= ms;

/** What outside the queue keeps `job` waiting, by the machine's last reading. */
function liveBlocks(job, running, ctx) {
  const machine = fresh(ctx);
  if (!machine) return [];
  const { config, now } = ctx;
  const blocks = ownerBlocks(job, running, ctx);
  const busy = (percent) => atLeast(percent, config.busyPercent);
  if (job.exclusive) {
    if (!running.length && !waitedOut(job, QUIET_WAIT_MS, ctx) && !isQuiet(ctx)) blocks.push({ why: "not-quiet" });
    return blocks;
  }
  for (const lock of job.locks) {
    const holders = running.filter((j) => j.locks.includes(lock)).length;
    // A reading taken while one of the queue's own held the lock counted that one too.
    const outside = Math.max(0, (machine.outside?.[lock] ?? 0) - holders);
    if (outside && holders < (config.limits[lock] ?? 1) && holders + outside >= (config.limits[lock] ?? 1)) blocks.push({ why: "outside", lock });
  }
  const long = isLong(job, ctx);
  if (waitedOut(job, LOAD_WAIT_MS, ctx) && !running.some((j) => isLong(j, ctx))) return blocks;
  if (machine.ramTotalGb) {
    const unseen = running.filter((j) => j.startedAtMs > machine.atMs - RAMP_MS);
    const freeGb = machine.ramFreeGb - sum(unseen, "ramGb");
    // A short job goes on while half of what it asks for is there: it is soon gone.
    if (freeGb < job.ramGb * (long ? 1 : 0.5) || (long && busy((1 - freeGb / machine.ramTotalGb) * 100))) blocks.push({ why: "ram-busy" });
  }
  if (long && busy(machine.cpuPercent)) blocks.push({ why: "cpu-busy" });
  if (job.gpu > 0 && (busy(machine.gpuPercent) || busy(machine.gpuMemoryPercent))) blocks.push({ why: "gpu-busy" });
  return blocks;
}

/** When the running jobs will have made room for `job`, and which of them are still running then. */
function reservationFor(job, running, ctx) {
  let left = running;
  for (const r of [...running].sort((a, b) => expectedEnd(a, ctx.now) - expectedEnd(b, ctx.now))) {
    left = left.filter((j) => j !== r);
    if (!queueBlocks(job, left, ctx).length) return { job, atMs: expectedEnd(r, ctx.now), left };
  }
  return null;
}

/** Whether starting `job` now would keep the reserved one waiting past its time (`longOnly`: that one waits for the long jobs to end). */
const delays = (job, reserved, ctx) =>
  reserved.longOnly ? isLong(job, ctx) : ctx.now + job.estimateMs > reserved.atMs && queueBlocks(reserved.job, [...reserved.left, { ...job, state: "running", startedAtMs: ctx.now }], ctx).length > 0;

/** The machine is this benchmark's as soon as it goes quiet: nothing may start before it. */
const waitsForQuiet = (blocks) => blocks.length === 1 && blocks[0].why === "not-quiet";

/** Whether the time a job is held by the machine's load runs on (lib/compute/queue.js keeps it as `loadSinceMs`). */
export const heldByLoad = (blocks) => waitsForQuiet(blocks) || blocks.some((b) => LOAD.has(b.why));

/**
 * The verdict on each waiting job, in order.
 * @param {{ jobs: object[], machine?: object | null, config: object, now: number }} ctx `machine` as
 *   lib/compute/machine.js reads it (null: unknown, nothing is held for it), `config` from queueConfig
 * @returns {Map<string, { start: boolean, position: number, blocks: { why: string, by?: string[], lock?: string }[] }>}
 */
export function decide(ctx) {
  const verdicts = new Map();
  const running = ctx.jobs.filter((j) => j.state === "running");
  let reserved = null;
  for (const [i, job] of inOrder(ctx.jobs).entries()) {
    const byQueue = queueBlocks(job, running, ctx);
    const byOthers = liveBlocks(job, running, ctx);
    let blocks = [...byQueue, ...byOthers];
    if (!blocks.length && reserved && delays(job, reserved, ctx)) blocks = [{ why: "reserved", by: [reserved.job.id] }];
    verdicts.set(job.id, { start: !blocks.length, position: i + 1, blocks });
    if (!blocks.length) running.push({ ...job, state: "running", startedAtMs: ctx.now });
    else if (!reserved && byQueue.length && !byOthers.length) reserved = reservationFor(job, running, ctx);
    else if (!reserved && byOthers.every((b) => LOAD.has(b.why)) && waitedOut(job, LOAD_WAIT_MS, ctx)) reserved = { job, longOnly: true };
    else if (!reserved && waitsForQuiet(blocks)) reserved = { job, atMs: ctx.now, left: [] };
  }
  return verdicts;
}

const minutes = (ms) => `${Math.max(1, Math.round(ms / 60_000))} min`;
const LOCK_NAMES = { "unity-editor": "the Unity editor", docker: "Docker", install: "the package installs" };
const lockName = (lock) => LOCK_NAMES[lock] ?? (lock.startsWith("once:") ? "this very check on this very code" : lock);
const SAYS = {
  benchmark: (who) => `a benchmark has the machine to itself: ${who}`,
  exclusive: (who) => `it needs the machine to itself, and ${who} is running`,
  lock: (who, b) => `${lockName(b.lock)} is taken by ${who}`,
  gpu: (who) => `the GPU is taken by ${who}`,
  ram: (who) => `not enough memory beside ${who}`,
  cpu: (who) => `not enough CPU beside ${who}`,
  reserved: (who) => `the next place is for ${who}`,
  outside: (_who, b) => `${lockName(b.lock)} is in use outside the queue`,
  owner: () => "the owner is using this machine",
  "not-quiet": () => "the machine isn't quiet yet (programs outside the queue are busy)",
  "ram-busy": () => "the machine is short of memory",
  "cpu-busy": () => "the machine's CPU is busy",
  "gpu-busy": () => "the machine's GPU is busy",
};

/** A verdict's reasons as sentences, each job in the way with how long it has been running and should still take. */
export function explain(blocks, { jobs, now }) {
  const name = (id) => {
    const j = jobs.find((x) => x.id === id);
    if (!j) return "another job";
    const left = j.state === "running" ? `, ${minutes(now - j.startedAtMs)} in, about ${minutes(expectedEnd(j, now) - now)} left` : ", waiting";
    return `"${j.label}" (${j.kind}${left})`;
  };
  return blocks.map((b) => SAYS[b.why]((b.by ?? []).slice(0, 2).map(name).join(" and ") + ((b.by?.length ?? 0) > 2 ? ` and ${b.by.length - 2} more` : ""), b));
}
