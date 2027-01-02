import { workerCheckoutsPath } from "../paths.js";
import { readJsonSafe, updateJsonFile } from "../json-store.js";
import { normalizePathNative, pathsEqual } from "../fs-paths.js";

/**
 * The checkouts given to workers (a subagent, a delegated task, a swarm's worker) by `worktree --worker`
 * (lib/worktree/worker.js). T3 and the CLIs don't know a worker uses one, so this record is what keeps it from being
 * given away while the worker is at it, and what says it is free again:
 * `{ path, repo, branch, bot, ticket, sessionId, agentId, threadId, takenAt, seenAt, doneAt, savedAt }`. `ticket` ties it to the
 * session it was asked for (the harness hooks know a worker by it), `agentId` to a subagent of `sessionId`, and `doneAt`
 * is set when that session's turn ended or that subagent was done; `savedAt` when its unfinished work was looked at for
 * the workers after it (lib/worktree/worker-leftovers.js).
 */

/** The pool of workers no bot is behind (its worktrees are `<repo>-wt-worker-<n>`); stands where a bot's id would. */
export const WORKER_POOL = "worker";

/** A worker not heard from for this long is gone (its process was killed, its machine slept): its checkout is free. */
const SILENT_MS = 24 * 60 * 60_000;
/** How often a session that is still about is noted, at most: one write for a busy thread's many turns. */
const TOUCH_MS = 60 * 60_000;
/** Records kept, the newest; older finished ones are dropped. */
const KEEP = 200;

/** `deps.dir`: the data folder, as the thread store takes it (tests). */
const storeFile = (deps) => workerCheckoutsPath(deps.dir);
const nowOf = (deps) => deps.nowMs ?? Date.now();
const isRecord = (c) => c && typeof c === "object" && typeof c.path === "string";

/** Every recorded worker checkout, newest last. */
export function listWorkerCheckouts(deps = {}) {
  const data = readJsonSafe(storeFile(deps));
  return Array.isArray(data?.checkouts) ? data.checkouts.filter(isRecord) : [];
}

/** Whether the worker may still be at work there. */
export function isWorkerActive(record, deps = {}) {
  return !record.doneAt && nowOf(deps) - Date.parse(record.seenAt ?? record.takenAt) < SILENT_MS;
}

function update(fn, deps) {
  return updateJsonFile(
    storeFile(deps),
    (data) => {
      const list = Array.isArray(data.checkouts) ? data.checkouts.filter(isRecord) : [];
      const result = fn(list);
      data.checkouts = list.slice(-KEEP);
      return result;
    },
    { ...deps, empty: () => ({ checkouts: [] }) },
  );
}

/** Gives a checkout to a worker, in place of the record of whoever had it before. */
export function recordWorkerCheckout(record, deps = {}) {
  const at = new Date(nowOf(deps)).toISOString();
  const stored = { ...record, path: normalizePathNative(record.path), takenAt: at, seenAt: at };
  update((list) => {
    const old = list.findIndex((c) => pathsEqual(c.path, record.path));
    if (old !== -1) list.splice(old, 1);
    list.push(stored);
  }, deps);
  return stored;
}

/**
 * Forgets who had the checkout at `p`: a launch or a thread has it now, so a follow-up to that worker doesn't put it back
 * to work in it.
 */
export function dropWorkerCheckout(p, deps = {}) {
  const there = (c) => pathsEqual(c.path, p);
  if (!listWorkerCheckouts(deps).some(there)) return;
  update((list) => list.splice(0, list.length, ...list.filter((c) => !there(c))), deps);
}

/** Notes that what the worker of `record` left was saved (or there was nothing): not looked at again until it does more. */
export function noteWorkerSaved(record, deps = {}) {
  update((list) => {
    const same = list.find((c) => c.path === record.path && c.takenAt === record.takenAt);
    if (same) same.savedAt = new Date(nowOf(deps)).toISOString();
  }, deps);
}

/** Notes that the session whose records `match` takes is still about: those not done stay its own. */
export function touchWorkerCheckouts(match, deps = {}) {
  const due = (c) => !c.doneAt && match(c) && nowOf(deps) - Date.parse(c.seenAt ?? c.takenAt) > TOUCH_MS;
  if (!listWorkerCheckouts(deps).some(due)) return;
  update((list) => {
    for (const c of list) if (due(c)) c.seenAt = new Date(nowOf(deps)).toISOString();
  }, deps);
}

/**
 * The records nobody was heard of for a day that a thread asked for itself (no ticket): a thread comes back after days,
 * and it has its checkouts until it is settled. Whether it still is there is its backend's to say.
 */
export const silentThreadCheckouts = (deps = {}) => listWorkerCheckouts(deps).filter((c) => c.threadId && !c.ticket && !c.agentId && !c.doneAt && !isWorkerActive(c, deps));

/** The checkout given for `ticket`, or null while there is none (or another worker has it since). */
export function workerCheckoutFor(ticket, deps = {}) {
  return (ticket && listWorkerCheckouts(deps).findLast((c) => c.ticket === ticket)) || null;
}

/**
 * Notes that the worker started (`done: false`) or ended (`done: true`) a turn, for the record `match` takes. Returns
 * the record, or null when there is none. `landing`: how its work stood against what had landed (lib/repo/landing-check.js),
 * null when that wasn't checked; `told`: it was sent back to resolve the conflict, which is done once until there is none.
 */
export function markWorkerCheckout(match, { done, landing, told = false }, deps = {}) {
  if (!listWorkerCheckouts(deps).some(match)) return null;
  return update((list) => {
    const record = list.findLast(match);
    if (!record) return null;
    record.seenAt = new Date(nowOf(deps)).toISOString();
    if (done) record.doneAt = record.seenAt;
    else delete record.doneAt;
    if (landing) record.landing = landing;
    else if (landing === null) delete record.landing;
    if (told) record.conflictToldAt = record.seenAt;
    else if (landing && !landing.conflicts.length) delete record.conflictToldAt;
    return { ...record };
  }, deps);
}
