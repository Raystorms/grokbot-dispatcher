import { computeQueuePath } from "../paths.js";
import { readJsonForUpdate, sleepSync, withFileLock, writeJsonAtomic } from "../json-store.js";

/**
 * The device's compute queue (`compute-queue.json`): `jobs` (waiting, running, or `left`: a waiting job whose process
 * went away, kept a while so the same command run again gets its place back), `history` (how long each job took, by
 * its key) and `recent` (the last finished ones, for `compute status`). Every `compute run` on the device reads and
 * changes it under the file's lock; there is no process that owns it. `memoryStopMs`: when a job was last stopped for
 * the memory it took (lib/compute/memory-guard.js).
 *
 * A damaged file reads as an empty queue and is written over, unlike the other stores: a queue nobody can join would
 * stop every heavy job on the device, and each live job puts itself back with its next heartbeat. One that can't be
 * read just now (a virus scanner has it open) is no such file: it is tried again, and then an error.
 */

/** Jobs whose durations are remembered, the longest unused dropped first. */
const HISTORY_MAX = 300;
const DURATIONS_KEPT = 5;
const RECENT_MAX = 50;

const isMap = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);

function normalized(data) {
  const raw = isMap(data) ? data : {};
  const jobs = Object.fromEntries(
    Object.entries(isMap(raw.jobs) ? raw.jobs : {}).filter(([, j]) => isMap(j) && Number.isFinite(j.joinedAtMs) && Number.isFinite(j.estimateMs) && Array.isArray(j.locks)),
  );
  return { jobs, history: isMap(raw.history) ? raw.history : {}, recent: Array.isArray(raw.recent) ? raw.recent.filter(isMap) : [], ...(Number.isFinite(raw.memoryStopMs) ? { memoryStopMs: raw.memoryStopMs } : {}) };
}

const fileOf = (deps) => deps.computeFile ?? computeQueuePath();

const READ_TRIES = 20;
const READ_RETRY_MS = 50;

/** The queue as it is now (no lock): `{ jobs, history, recent }`. */
export function readComputeQueue(deps = {}) {
  for (let tries = 1; ; tries++) {
    try {
      return normalized((deps.readJson ?? readJsonForUpdate)(fileOf(deps), () => null, { corrupt: () => null }));
    } catch (e) {
      if (tries >= READ_TRIES) throw e;
      (deps.sleepSync ?? sleepSync)(READ_RETRY_MS);
    }
  }
}

/** Locked read-modify-write of the queue: `fn(queue)` changes it in place; returns what `fn` returned. */
export function updateComputeQueue(fn, deps = {}) {
  const file = fileOf(deps);
  return withFileLock(
    file,
    () => {
      const queue = readComputeQueue(deps);
      const before = JSON.stringify(queue);
      const result = fn(queue);
      if (JSON.stringify(queue) !== before) writeJsonAtomic(file, queue, { pretty: true });
      return result;
    },
    deps,
  );
}

/** What is remembered of a job that ended: its duration when it worked (a failed run may have stopped early), and its wait. */
export function recordFinished(queue, { key, kind, long, waitedMs, ranMs, ok, atMs }) {
  queue.recent = [{ kind, long, waitedMs, ranMs, ok, atMs }, ...queue.recent].slice(0, RECENT_MAX);
  if (!ok || !key) return;
  queue.history[key] = { atMs, ms: [ranMs, ...(Array.isArray(queue.history[key]?.ms) ? queue.history[key].ms : [])].slice(0, DURATIONS_KEPT) };
  const keys = Object.keys(queue.history);
  if (keys.length > HISTORY_MAX) {
    for (const old of keys.sort((a, b) => (queue.history[b].atMs ?? 0) - (queue.history[a].atMs ?? 0)).slice(HISTORY_MAX)) delete queue.history[old];
  }
}

/** The median of the job's last successful durations in ms, or null when it has none. */
export function measuredMs(queue, key) {
  const ms = (queue.history[key]?.ms ?? []).filter((n) => Number.isFinite(n) && n >= 0).sort((a, b) => a - b);
  return ms.length ? ms[Math.floor((ms.length - 1) / 2)] : null;
}
