import { mkdirSync, existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { botsDir, notifyStatePath } from "../paths.js";
import { readJsonSafe, writeJsonAtomic } from "../json-store.js";
import { recordBackend } from "../backend/default.js";

/**
 * All bot-launched threads from ~/.grokbot-dispatcher/<bot>.threads.json, each with the backend that runs it
 * (a record that names none: the default backend's); first log wins on duplicates.
 */
export function readTrackedThreads(deps = {}) {
  const dir = deps.botsDir ?? botsDir();
  if (!existsSync(dir)) return [];
  const seen = new Set();
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith(".threads.json")) continue;
    const bot = name.slice(0, -".threads.json".length);
    const data = readJsonSafe(path.join(dir, name));
    const threads = Array.isArray(data?.threads) ? data.threads : [];
    for (const rec of threads) {
      if (!rec?.threadId || seen.has(rec.threadId)) continue;
      seen.add(rec.threadId);
      // `pauseAt` (launch --pause-at): the thread's own low-usage threshold, null = off (lib/usage/pause/controller.js).
      out.push({ bot, threadId: rec.threadId, backend: recordBackend(rec), ...(Object.prototype.hasOwnProperty.call(rec, "pauseAt") ? { pauseAt: rec.pauseAt } : {}) });
    }
  }
  return out;
}

const MISSING = Symbol("missing");
const CORRUPT = Symbol("corrupt");

/** One backend's watcher state (`deps.backend`; left out: the default backend's, notify-state.json). */
export function readNotifyState(deps = {}) {
  const file = deps.stateFile ?? notifyStatePath(deps.backend);
  const data = readJsonSafe(file, () => MISSING, { corrupt: () => CORRUPT });
  if (data === MISSING) return { exists: false, state: { version: 1, threads: {} } };
  // JSON `null` has no fields to read: treated as corrupt, like an unparsable file.
  if (data === CORRUPT || data === null) {
    // Corrupt file: keep catching up, but only states newer than its last write (no replay flood).
    let createdAt;
    try {
      createdAt = statSync(file).mtime.toISOString();
    } catch {
      createdAt = new Date().toISOString();
    }
    return { exists: true, state: { version: 1, createdAt, threads: {} } };
  }
  const threads = data && typeof data.threads === "object" && data.threads ? data.threads : {};
  // userSeen: threadId -> latestUserMessageAt already classified (takeover detection).
  const userSeen = data && typeof data.userSeen === "object" && data.userSeen ? data.userSeen : {};
  // holdSeen: threadId -> { runId, at, completed?, endedAt? } when a hold for pending work was first seen (stall window),
  // and whether it held that run's completion (listed in the next wake if the thread moves on, also after a restart).
  const holdSeen = data && typeof data.holdSeen === "object" && data.holdSeen ? data.holdSeen : {};
  // jobHolds: threadId -> completed wake held for background jobs (lib/worktree/jobs/index.js).
  const jobHolds = data && typeof data.jobHolds === "object" && data.jobHolds ? data.jobHolds : {};
  // lastSeenAt: when the watcher last heard from T3; a restart sends a final wake for what ended after it.
  const lastSeenAt = typeof data?.lastSeenAt === "string" ? data.lastSeenAt : undefined;
  // finalWatch: threadIds still owed a final wake by a watcher that stopped before sending it.
  const finalWatch = Array.isArray(data?.finalWatch) ? data.finalWatch.filter((id) => typeof id === "string") : undefined;
  // hiddenRuns: threadId -> runIds whose end is still to be looked up (a run superseded while in flight).
  const hiddenRuns = {};
  if (data && typeof data.hiddenRuns === "object" && data.hiddenRuns && !Array.isArray(data.hiddenRuns)) {
    for (const [threadId, runs] of Object.entries(data.hiddenRuns)) {
      const ids = Array.isArray(runs) ? runs.filter((id) => typeof id === "string") : [];
      if (ids.length) hiddenRuns[threadId] = ids;
    }
  }
  // busyRuns: threadId -> the latest run last seen busy (its end is looked up if a newer run replaced it).
  const busyRuns = {};
  if (data && typeof data.busyRuns === "object" && data.busyRuns && !Array.isArray(data.busyRuns)) {
    for (const [threadId, runId] of Object.entries(data.busyRuns)) if (typeof runId === "string" && runId) busyRuns[threadId] = runId;
  }
  // pauses: threadId -> low-usage pause under way; pauseAsked: threadId -> run last asked to pause (lib/usage/pause/controller.js).
  const obj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
  const pauses = {};
  for (const [threadId, p] of Object.entries(obj(data?.pauses))) if (p && typeof p === "object" && typeof p.bot === "string" && typeof p.phase === "string") pauses[threadId] = p;
  const pauseAsked = {};
  for (const [threadId, runId] of Object.entries(obj(data?.pauseAsked))) if (typeof runId === "string") pauseAsked[threadId] = runId;
  // limitArms: threadId -> the limit auto-resume decided for its run (lib/watcher/core/limit-arms.js).
  const limitArms = {};
  for (const [threadId, a] of Object.entries(obj(data?.limitArms))) if (a && typeof a === "object" && typeof a.runId === "string") limitArms[threadId] = a;
  // settling: threadId -> a run end waiting out its bot's settle window, or due and not yet recorded (lib/watcher/core/settle.js).
  const settling = {};
  for (const [threadId, p] of Object.entries(obj(data?.settling))) if (p && typeof p.key === "string" && p.item?.payload && typeof p.item.payload === "object") settling[threadId] = p;
  // foldedEnds: threadId -> run ends that woke nobody, for the thread's next wake (lib/watcher/core/folds.js).
  const foldedEnds = {};
  for (const [threadId, list] of Object.entries(obj(data?.foldedEnds))) {
    const ends = Array.isArray(list) ? list.filter((e) => e && typeof e.key === "string" && typeof e.runId === "string" && typeof e.status === "string") : [];
    if (ends.length) foldedEnds[threadId] = ends;
  }
  return {
    exists: true,
    state: {
      version: 1, createdAt: data.createdAt, lastSeenAt, threads, userSeen, holdSeen, jobHolds,
      ...(finalWatch?.length ? { finalWatch } : {}),
      ...(Object.keys(hiddenRuns).length ? { hiddenRuns } : {}),
      ...(Object.keys(busyRuns).length ? { busyRuns } : {}),
      pauses,
      pauseAsked,
      ...(Object.keys(limitArms).length ? { limitArms } : {}),
      ...(Object.keys(settling).length ? { settling } : {}),
      ...(Object.keys(foldedEnds).length ? { foldedEnds } : {}),
    },
  };
}

export function writeNotifyState(state, deps = {}) {
  const file = deps.stateFile ?? notifyStatePath(deps.backend);
  mkdirSync(path.dirname(file), { recursive: true });
  writeJsonAtomic(file, state, { pretty: true });
}
