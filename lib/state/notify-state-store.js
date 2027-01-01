import { mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { notifyStatePath } from "../paths.js";
import { readJsonSafe, writeJsonAtomic } from "../json-store.js";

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
  // pauses: threadId -> low-usage pause under way; pauseAsked: threadId -> run last asked to pause (lib/watcher/core/pause/controller.js).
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
  // worktreeStalls: threadId -> the worktree stall check decided for its run (lib/watcher/core/stall-worktree.js).
  const worktreeStalls = {};
  for (const [threadId, w] of Object.entries(obj(data?.worktreeStalls))) if (w && typeof w === "object" && typeof w.runId === "string") worktreeStalls[threadId] = w;
  // woken: threadId -> wakeId -> { sentAt, resends?, userOnly? }: the wakes that went out for it (lib/watcher/core/woken.js).
  const woken = {};
  for (const [threadId, ids] of Object.entries(obj(data?.woken))) {
    const kept = {};
    for (const [id, w] of Object.entries(obj(ids))) if (w && typeof w === "object" && typeof w.sentAt === "string") kept[id] = w;
    if (Object.keys(kept).length) woken[threadId] = kept;
  }
  // nudges: threadId -> the run a turn that ended early was nudged for, so a restart doesn't nudge it twice (delivery.js).
  const nudges = {};
  for (const [threadId, n] of Object.entries(obj(data?.nudges))) if (n && typeof n === "object" && typeof n.runId === "string") nudges[threadId] = n;
  // wakeCap: threadId -> when each wake counted for its wake cap went out (lib/watcher/core/cap.js).
  const wakeCap = {};
  for (const [threadId, list] of Object.entries(obj(data?.wakeCap))) {
    const times = Array.isArray(list) ? list.filter((t) => typeof t === "string" && Number.isFinite(Date.parse(t))) : [];
    if (times.length) wakeCap[threadId] = times;
  }
  // claims: threadId -> the bot's claim of it (the thread store's `claimedAt`) the watcher applied (lib/watcher/core/claims.js).
  const claims = {};
  for (const [threadId, at] of Object.entries(obj(data?.claims))) if (typeof at === "string") claims[threadId] = at;
  // authTold: the credentials problem a bot was told of and that isn't fixed yet (lib/watcher/auth-keeper.js).
  const authTold = ["renew-failed", "refused"].includes(data?.authTold) ? data.authTold : undefined;
  return {
    // A file written before the backend was ever heard from (to keep `authTold`): the first pass is still to come.
    exists: lastSeenAt !== undefined || Object.keys(threads).length > 0,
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
      ...(Object.keys(worktreeStalls).length ? { worktreeStalls } : {}),
      ...(Object.keys(woken).length ? { woken } : {}),
      ...(Object.keys(wakeCap).length ? { wakeCap } : {}),
      ...(Object.keys(nudges).length ? { nudges } : {}),
      ...(Object.keys(claims).length ? { claims } : {}),
      ...(authTold ? { authTold } : {}),
    },
  };
}

export function writeNotifyState(state, deps = {}) {
  const file = deps.stateFile ?? notifyStatePath(deps.backend);
  mkdirSync(path.dirname(file), { recursive: true });
  writeJsonAtomic(file, state, { pretty: true });
}

/**
 * The writer of a running watcher's state: each call writes `state` when it changed since the last write that landed.
 * Never throws: a failed write is logged and returns false.
 * @returns {() => boolean}
 */
export function notifyStateWriter(state, { log, ...deps }) {
  let lastWritten = null;
  return () => {
    try {
      const text = JSON.stringify(state);
      if (text === lastWritten) return true;
      writeNotifyState(state, deps);
      lastWritten = text;
      return true;
    } catch (e) {
      log("state-write-failed", { error: e?.message });
      return false;
    }
  };
}
