import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  openSync,
  closeSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { redactSecrets } from "./output.js";
import {
  botSentLogPath,
  DATA_DIR_ENV,
  DRY_RUN_DIR,
  WATCH_LAST_FILE,
  WATCH_PID_FILE,
  dataDir,
  dryRunWatchDir,
  legacyDataDir,
  watcherLastPath,
  watcherLogPath,
  watcherPidPath,
  watcherSpawnLockPath,
  watchDir,
} from "./paths.js";
import { envName, envValue } from "./env.js";
import { sleepMs } from "./json-store.js";
import { openWorker } from "./backends/index.js";
import { readNotifyConfig } from "./notify-config.js";
import { deliverWake } from "./notify-send.js";
import { toWake } from "./wake-format.js";
import { readNotifyState, readTrackedThreads, writeAtomic, writeNotifyState } from "./notify-state.js";
import { createWatcherCore } from "./watcher-core.js";
import { createPollLoop } from "./watch-stream.js";
import { recordSentMessage, sentByThread } from "./sent-log.js";
import { readTakeovers, updateTakeover } from "./takeover.js";
import { readAutoResumeOptOuts } from "./limit-resume.js";
import { lastReadAt } from "./thread-read.js";
import { headCommit } from "./wake-result.js";
import { listProcesses, watchJobExits } from "./worktree-jobs.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.join(HERE, "..", "bin", "grokbot-dispatcher.mjs");
/** The legacy `t3bot` entry script next to it (the same CLI); a watcher it started is this checkout's too. */
const LEGACY_BIN_NAME = "t3bot.mjs";

export const HEARTBEAT_MS = 15_000;
export const STALE_AFTER_MS = 90_000;
/** T3 unreachable this long: exit; the next command starts a fresh watcher. */
export const GIVE_UP_UNREACHABLE_MS = 30 * 60_000;
const OWNERSHIP_SETTLE_MS = 1500;
const RESULT_LOOKUP_TIMEOUT_MS = 15_000;
const PROJECTION_LOOKUP_TIMEOUT_MS = 60_000;
/** One command the watcher sends itself (a low-usage pause: the ask, the compaction, the resume). */
const DISPATCH_TIMEOUT_MS = 30_000;
const SPAWN_LOCK_TTL_MS = 15_000;
const LOG_MAX_BYTES = 1_000_000;
const LOG_ERROR_MAX = 4000;
/** One shell snapshot (token + request + body); the fetch has none of its own, and a hang here holds the first poll and the stream start. */
const POLL_TIMEOUT_MS = 45_000;

/** Rejects with `message` if `promise` hasn't settled within `ms`; the timer doesn't keep the process up. */
export function withTimeout(promise, ms, message = "timed out") {
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

/** Directories of the CLI sources: lib, each folder in it (connectors, commands), and bin. */
export function codeDirs() {
  let sub = [];
  try {
    sub = readdirSync(HERE, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => path.join(HERE, d.name));
  } catch {
    /* ignore */
  }
  return [HERE, ...sub, path.dirname(BIN_PATH)];
}

/** Max mtime of the CLI sources; a pulled update changes it so the old watcher gets replaced. */
export function codeStamp() {
  let max = 0;
  for (const dir of codeDirs()) {
    try {
      for (const name of readdirSync(dir)) {
        if (!/\.(m?js)$/.test(name)) continue;
        max = Math.max(max, statSync(path.join(dir, name)).mtimeMs);
      }
    } catch {
      /* ignore */
    }
  }
  return Math.round(max);
}

export function normPath(p) {
  const r = path.resolve(p);
  return process.platform === "win32" ? r.toLowerCase() : r;
}

/**
 * Whether this checkout may replace a running watcher as outdated. Only the same checkout
 * replaces its own watcher: a watcher from another checkout (e.g. a bot's worktree) is left
 * alone, otherwise two checkouts kill each other's watcher on every command.
 * Pid files from before binPath was recorded count as this checkout's.
 */
export function isReplaceableBy(info, binPath = BIN_PATH, stamp = codeStamp()) {
  if (!info) return false;
  return isSameCheckout(info.binPath, binPath) && info.codeStamp !== stamp;
}

/** A watcher's recorded entry script is `binPath` or the legacy `t3bot` one next to it (unrecorded: yes). */
export function isSameCheckout(otherBinPath, binPath = BIN_PATH) {
  if (!otherBinPath) return true;
  const other = normPath(otherBinPath);
  return other === normPath(binPath) || other === normPath(path.join(path.dirname(binPath), LEGACY_BIN_NAME));
}

export function readPidFile(deps = {}) {
  const file = deps.pidFile ?? watcherPidPath();
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Keep what a watcher that is going away had seen (its pid record: last poll, last stream event), so
 * the next one can send a final wake for a thread that ended after it. With `keepNewer`, a record
 * that had seen more recently stays (an older watcher stopped late must not set the catch-up back).
 * Never throws.
 */
export function recordLastWatcher(info, deps = {}) {
  if (!info?.pid) return;
  try {
    const file = deps.lastFile ?? watcherLastPath();
    if (deps.keepNewer && seenMs(readLastWatcher({ lastFile: file })) >= seenMs(info)) return;
    mkdirSync(path.dirname(file), { recursive: true });
    const { pid, startedAt, heartbeatAt, lastEventAt, lastPollAt } = info;
    writeAtomic(file, `${JSON.stringify({ pid, startedAt, heartbeatAt, lastEventAt, lastPollAt, stoppedAt: new Date().toISOString() })}
`);
  } catch {
    /* best effort */
  }
}

export function readLastWatcher(deps = {}) {
  try {
    return JSON.parse(readFileSync(deps.lastFile ?? watcherLastPath(), "utf8"));
  } catch {
    return null;
  }
}

/** When a previous watcher last heard from T3, from its pid record(s); null when unknown. */
export function previousSeenAt(...infos) {
  const times = infos.flatMap((i) => [i?.lastEventAt, i?.lastPollAt]).map((v) => Date.parse(v ?? "")).filter(Number.isFinite);
  return times.length ? new Date(Math.max(...times)).toISOString() : null;
}

function seenMs(info) {
  const at = previousSeenAt(info);
  return at ? Date.parse(at) : -Infinity;
}

export function isPidAlive(pid, deps = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const kill = deps.kill ?? process.kill.bind(process);
  try {
    kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
}

/** Running = pid alive and heartbeat fresh (guards against Windows pid reuse). */
export function watcherLiveness(info, nowMs = Date.now(), deps = {}) {
  if (!info?.pid) return { running: false, reason: "no-pid-file" };
  const alive = isPidAlive(info.pid, deps);
  const beat = Date.parse(info.heartbeatAt ?? "");
  const ageMs = Number.isFinite(beat) ? nowMs - beat : Infinity;
  if (!alive) return { running: false, reason: "process-gone", heartbeatAgeMs: ageMs };
  if (ageMs > STALE_AFTER_MS) return { running: false, reason: "heartbeat-stale", heartbeatAgeMs: ageMs };
  return { running: true, heartbeatAgeMs: ageMs };
}

export function watcherStatus(deps = {}) {
  const info = readPidFile(deps);
  const live = watcherLiveness(info, Date.now(), deps);
  return {
    running: live.running,
    ...(live.running ? {} : { reason: live.reason }),
    pid: info?.pid ?? null,
    startedAt: info?.startedAt ?? null,
    heartbeatAgeSec: Number.isFinite(live.heartbeatAgeMs) ? Math.round(live.heartbeatAgeMs / 1000) : null,
    stream: info?.stream ?? null,
    trackedThreads: info?.trackedThreads ?? null,
    lastEventAt: info?.lastEventAt ?? null,
    lastPollAt: info?.lastPollAt ?? null,
    notified: info?.notified ?? null,
    lastError: info?.lastError ?? null,
    dryRun: info?.dryRun ?? false,
    binPath: info?.binPath ?? null,
    outdated: live.running ? isReplaceableBy(info) : undefined,
    logPath: watcherLogPath(),
  };
}

function tryTakeSpawnLock() {
  const file = watcherSpawnLockPath();
  mkdirSync(path.dirname(file), { recursive: true });
  try {
    closeSync(openSync(file, "wx"));
    return true;
  } catch {
    try {
      if (Date.now() - statSync(file).mtimeMs > SPAWN_LOCK_TTL_MS) {
        unlinkSync(file);
        closeSync(openSync(file, "wx"));
        return true;
      }
    } catch {
      /* someone else won */
    }
    return false;
  }
}

export function spawnWatcherDetached(deps = {}) {
  const spawnImpl = deps.spawn ?? spawn;
  const args = [BIN_PATH, "watch", "--run", ...(deps.dryRun ? ["--dry-run"] : [])];
  const child = spawnImpl(process.execPath, args, {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    // Not the caller's directory (often a bot's worktree): the watcher must not pin it.
    cwd: homedir(),
    // Its folders resolved here: a relative GROKBOT_DISPATCHER_HOME or watch dir means this caller's folder.
    env: {
      ...process.env,
      [envName("NO_WATCH")]: "1",
      ...(process.env[DATA_DIR_ENV] ? { [DATA_DIR_ENV]: dataDir() } : {}),
      ...(envValue("WATCH_DIR") ? { [envName("WATCH_DIR")]: watchDir() } : {}),
    },
  });
  child.unref();
  return child.pid;
}

/**
 * Whether a watcher started by `ensureWatcherRunning` is a dry run. `watch` decides explicitly. A
 * lazy start (any thread command) in an isolated GROKBOT_DISPATCHER_WATCH_DIR is always a dry run, so a
 * test setup never POSTs to real webhooks; it only keeps the mode of an outdated watcher it replaces.
 */
export function lazyStartDryRun({ force, dryRun, info, running, env = process.env }) {
  if (force) return Boolean(dryRun);
  if (!envValue("WATCH_DIR", env)) return false;
  return running && typeof info?.dryRun === "boolean" ? info.dryRun : true;
}

/**
 * Start the watcher if it is not running (or is running this checkout's outdated code). Never throws.
 * @returns {{ started: boolean, pid?: number, reason?: string, dryRun?: boolean }}
 */
export function ensureWatcherRunning(deps = {}) {
  try {
    if (envValue("NO_WATCH") === "1" && !deps.force) return { started: false, reason: "disabled" };
    const info = readPidFile(deps);
    const live = watcherLiveness(info, Date.now(), deps);
    if (live.running && !isReplaceableBy(info)) return { started: false, reason: "running", pid: info.pid };
    const dryRun = lazyStartDryRun({ force: deps.force, dryRun: deps.dryRun, info, running: live.running });
    if (!(deps.tryTakeSpawnLock ?? tryTakeSpawnLock)()) return { started: false, reason: "spawn-in-progress" };
    if (live.running) {
      // Outdated code: replace it. The old process also exits once it sees a new pid in the file.
      try {
        process.kill(info.pid);
      } catch {
        /* ignore */
      }
    }
    const pid = spawnWatcherDetached({ ...deps, dryRun });
    return { started: true, pid, reason: live.running ? "outdated" : live.reason, dryRun };
  } catch (e) {
    return { started: false, reason: `error: ${redactSecrets(e?.message ?? String(e))}` };
  }
}

/** Prefix of the stop marks left next to the old pid file: one per legacy watcher and stop attempt. */
export const LEGACY_STOP_MARK_PREFIX = "watch.stopped-by-grokbot-dispatcher-";
const LEGACY_EXIT_WAIT_MS = 3000;
/** After a failed stop, how long commands leave that watcher alone (each try may wait LEGACY_EXIT_WAIT_MS). */
const LEGACY_RETRY_AFTER_MS = 10 * 60_000;
/** The watcher folders of the old ~/.t3/bots, relative to it: the watcher's and the dry-run one's. */
export const LEGACY_WATCH_DIRS = ["", DRY_RUN_DIR];

/** The old folder's watcher folders (main, dry run), each with its pid file. */
export function legacyWatcherFolders(from = legacyDataDir()) {
  return LEGACY_WATCH_DIRS.map((rel) => ({ rel, dir: path.join(from, rel), pidFile: path.join(from, rel, WATCH_PID_FILE) }));
}

/** A legacy watcher counts as this checkout's only when its pid file names this checkout (no guess). */
function isOurLegacyWatcher(info, binPath) {
  return Boolean(info?.binPath) && isSameCheckout(info.binPath, binPath);
}

/**
 * The stop mark for one watcher (pid and start time; a missing start time counts as empty) and stop
 * attempt: the first is `<prefix><id>.json`, a later one `<prefix><id>.<attempt>.json`.
 */
export function legacyStopMarkPath(pidFile, info, attempt = 0) {
  const id = createHash("sha256").update(`${info.pid}|${info.startedAt ?? ""}`).digest("hex").slice(0, 16);
  return path.join(path.dirname(pidFile), `${LEGACY_STOP_MARK_PREFIX}${id}${attempt ? `.${attempt}` : ""}.json`);
}

/** The stop attempts made for one watcher so far (their numbers, ascending). */
function stopMarkAttempts(pidFile, info) {
  const base = path.basename(legacyStopMarkPath(pidFile, info)).replace(/\.json$/, "");
  const attempts = [];
  for (const name of readdirSync(path.dirname(pidFile))) {
    if (name === `${base}.json`) attempts.push(0);
    else if (name.startsWith(`${base}.`)) {
      const n = Number(name.slice(base.length + 1).replace(/\.json$/, ""));
      if (Number.isInteger(n) && n > 0) attempts.push(n);
    }
  }
  return attempts.sort((a, b) => a - b);
}

function waitForExit(pid, deps) {
  const deadline = Date.now() + (deps.exitWaitMs ?? LEGACY_EXIT_WAIT_MS);
  while (isPidAlive(pid, deps) && Date.now() < deadline) sleepMs(50);
  return !isPidAlive(pid, deps);
}

/** A stop mark's age and outcome: empty while its process is stopping the watcher. Null when there is none. */
function readStopMark(mark) {
  try {
    const ageMs = Date.now() - statSync(mark).mtimeMs;
    let outcome = {};
    try {
      outcome = JSON.parse(readFileSync(mark, "utf8") || "{}") ?? {};
    } catch {
      /* written half: counts as stopping */
    }
    return { ageMs, ...outcome };
  } catch {
    return null;
  }
}

/**
 * A watcher this checkout started before the rename runs from the old folder (~/.t3/bots) and never
 * sees threads launched since the data moved. Stop it, the way an outdated watcher is replaced, so
 * the new one is the only one, and wait (briefly) until it has exited, so its files no longer change.
 * Its last-seen times go to `lastFile` (unless `recordLast` is false; a newer record there stays) so
 * the new watcher catches up from there. A watcher from another checkout is left alone (see
 * isReplaceableBy).
 *
 * Each stop attempt is made by whichever process creates its stop mark (next to the old pid file,
 * created exclusively; a later attempt gets the next number, so a claim is never replaced, and
 * removes the earlier marks once it has recorded its outcome): after a stop, the watcher's pid may
 * belong to another process while the old pid file still looks fresh. The mark then records the
 * outcome. The marks are the only files added to the old folder; nothing there is changed. A pid
 * file that doesn't name its checkout (from before that was recorded) counts as another checkout's.
 * A watcher that could not be stopped is left alone for LEGACY_RETRY_AFTER_MS
 * (reported as could-not-stop without trying), so commands don't each wait for it; a claim whose
 * process died before recording an outcome is followed by a new attempt. `mayStop: false` only
 * reports `would-stop`. Never throws.
 * @param {object} deps `legacyPidFile` (required), `mayStop`, `lastFile`, `recordLast`; `binPath`,
 *   `kill`, `nowMs`, `exitWaitMs`, `retryAfterMs` for tests
 * @returns {{ retired: boolean, reason?: string, pid?: number, error?: string }} reason:
 *   not-running, other-checkout, already-retired (it has exited), stopping (another process is
 *   stopping it and it hasn't exited yet), would-stop, could-not-stop or `error: …`
 */
export function retireLegacyWatcher(deps) {
  try {
    const pidFile = deps.legacyPidFile;
    const info = readPidFile({ pidFile });
    if (!watcherLiveness(info, deps.nowMs ?? Date.now(), deps).running) return { retired: false, reason: "not-running" };
    if (!isOurLegacyWatcher(info, deps.binPath ?? BIN_PATH)) return { retired: false, reason: "other-checkout", pid: info.pid };
    const pid = info.pid;
    const claimedElsewhere = () => (waitForExit(pid, deps) ? { retired: false, reason: "already-retired", pid } : { retired: false, reason: "stopping", pid });
    const attempts = stopMarkAttempts(pidFile, info);
    const latest = attempts.length ? attempts[attempts.length - 1] : -1;
    const attempt = latest + 1;
    const prior = latest >= 0 ? readStopMark(legacyStopMarkPath(pidFile, info, latest)) : null;
    if (prior?.stoppedAt) return { retired: false, reason: "already-retired", pid };
    if (prior?.failedAt && prior.ageMs < (deps.retryAfterMs ?? LEGACY_RETRY_AFTER_MS)) {
      return { retired: false, reason: "could-not-stop", pid, ...(prior.error ? { error: prior.error } : {}) };
    }
    // Another process is stopping it right now: give that a moment, so callers see it gone.
    if (prior && !prior.failedAt && prior.ageMs < (deps.exitWaitMs ?? LEGACY_EXIT_WAIT_MS) + 2000) return claimedElsewhere();
    if (deps.mayStop === false) return { retired: false, reason: "would-stop", pid };
    // No attempt yet, an old failure, or a claim whose process died before it recorded the outcome.
    const mark = legacyStopMarkPath(pidFile, info, attempt);
    try {
      closeSync(openSync(mark, "wx"));
    } catch (e) {
      if (e?.code === "EEXIST") return claimedElsewhere();
      throw e;
    }
    let error = null;
    try {
      (deps.kill ?? process.kill.bind(process))(pid);
    } catch (e) {
      if (e?.code !== "ESRCH") error = redactSecrets(e?.message ?? String(e));
    }
    // A refused kill (e.g. EPERM: another user's process) needs no wait.
    const stopped = error ? !isPidAlive(pid, deps) : waitForExit(pid, deps);
    const nowIso = new Date().toISOString();
    try {
      writeFileSync(mark, `${JSON.stringify(stopped ? { stoppedAt: nowIso } : { failedAt: nowIso, ...(error ? { error } : {}) })}\n`);
    } catch {
      /* an outcome-less mark counts as a dead claim once old: tried again then */
    }
    for (const n of attempts) {
      try {
        unlinkSync(legacyStopMarkPath(pidFile, info, n));
      } catch {
        /* already gone */
      }
    }
    if (!stopped) return { retired: false, reason: "could-not-stop", pid, ...(error ? { error } : {}) };
    if (deps.recordLast !== false) recordLastWatcher(info, { ...deps, keepNewer: true });
    return { retired: true, pid };
  } catch (e) {
    return { retired: false, reason: `error: ${redactSecrets(e?.message ?? String(e))}` };
  }
}

/**
 * retireLegacyWatcher for both watchers of the old folder `from` (main and dry run), each recording
 * its last-seen times in its folder in `to` (unless `recordLast` is false). Each result also names
 * the watcher's folder (`dir`, and `rel`: "" for the watcher, the dry-run folder's name). Never throws.
 * @param {object} [deps] `from`, `to` (default ~/.t3/bots, the data dir), `retireOne` for tests,
 *   and retireLegacyWatcher's deps
 */
export function retireLegacyWatchers(deps = {}) {
  const { from = legacyDataDir(), to = dataDir(), retireOne = retireLegacyWatcher, ...rest } = deps;
  if (normPath(from) === normPath(to)) return [{ retired: false, reason: "same-dir", dir: from }];
  return legacyWatcherFolders(from).map(({ rel, dir, pidFile }) => ({
    ...retireOne({ ...rest, legacyPidFile: pidFile, lastFile: path.join(to, rel, WATCH_LAST_FILE) }),
    rel,
    dir,
  }));
}

/**
 * Watchers still running from the old folder (main, dry run): what `watch --status` shows, since a
 * command leaves one from another checkout running (and one it can't stop) without saying so.
 */
export function legacyWatchersRunning(deps = {}) {
  const from = deps.from ?? legacyDataDir();
  if (normPath(from) === normPath(deps.to ?? dataDir())) return [];
  return legacyWatcherFolders(from).flatMap(({ dir, pidFile }) => {
    const info = readPidFile({ pidFile });
    if (!watcherLiveness(info, deps.nowMs ?? Date.now(), deps).running) return [];
    return [{ dir, pid: info.pid, binPath: info.binPath ?? null, sameCheckout: isOurLegacyWatcher(info, deps.binPath ?? BIN_PATH) }];
  });
}

export function stopWatcher(deps = {}) {
  const info = readPidFile(deps);
  const live = watcherLiveness(info, Date.now(), deps);
  let killed = false;
  if (live.running) {
    try {
      process.kill(info.pid);
      killed = true;
    } catch {
      killed = false;
    }
  }
  recordLastWatcher(info, deps);
  try {
    unlinkSync(deps.pidFile ?? watcherPidPath());
  } catch {
    /* ignore */
  }
  return { stopped: killed, pid: info?.pid ?? null, wasRunning: live.running };
}

/** One log line. Ids and status stay readable; only free-text error fields are redacted. */
export function formatLogLine(event, fields = {}, nowIso = new Date().toISOString()) {
  const safe = { ...fields };
  // Cut first: an error can carry a whole response body, and redaction time grows with the text.
  if (safe.error != null) safe.error = redactSecrets(String(safe.error).slice(0, LOG_ERROR_MAX));
  return JSON.stringify({ ...safe, at: nowIso, pid: process.pid, event });
}

export function makeLogger(file = watcherLogPath()) {
  return (event, fields = {}) => {
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      try {
        if (statSync(file).size > LOG_MAX_BYTES) renameSync(file, `${file}.1`);
      } catch {
        /* no file yet */
      }
      appendFileSync(file, `${formatLogLine(event, fields)}\n`, "utf8");
    } catch {
      /* logging must never crash the watcher */
    }
  };
}

/**
 * Long-running watcher loop (`grokbot-dispatcher watch --run [--dry-run]`). Everything it reads from or sends to
 * the worker side goes through the backend's `events` capability (lib/backends/; t3: live updates from
 * `orchestration.subscribeShell`, and `GET /api/orchestration/shell` on start and every poll interval
 * as safety net and catch-up).
 */
export async function runWatcher({ dryRun = false } = {}) {
  const log = makeLogger();
  // Any bot's session: one watcher serves every bot. A failed request drops it (reset), so the
  // next one reads the session again.
  let worker;
  try {
    worker = openWorker({});
  } catch (e) {
    log("exit-backend", { error: e?.message ?? String(e) });
    return;
  }
  if (!worker.supports("events")) {
    log("exit-backend", { error: `The "${worker.backend}" backend has no event stream (events), so the watcher can't run` });
    return;
  }
  process.on("unhandledRejection", (e) => log("unhandled-rejection", { error: e?.message ?? String(e) }));
  process.on("uncaughtException", (e) => {
    log("crash", { error: e?.message ?? String(e) });
    process.exit(1);
  });
  const pidFile = watcherPidPath();
  const startedAt = new Date().toISOString();
  const stamp = codeStamp();
  const status = {
    pid: process.pid,
    startedAt,
    codeStamp: stamp,
    binPath: BIN_PATH,
    dryRun,
    heartbeatAt: startedAt,
    stream: "connecting",
    trackedThreads: 0,
    lastEventAt: null,
    lastPollAt: null,
    notified: 0,
    lastError: null,
  };

  const ownsPidFile = () => readPidFile()?.pid === process.pid;
  const existing = readPidFile();
  if (
    watcherLiveness(existing).running &&
    existing.pid !== process.pid &&
    !isReplaceableBy(existing, BIN_PATH, stamp)
  ) {
    log("exit-duplicate", { otherPid: existing.pid });
    return;
  }

  // Only the claim and the owner write the pid file: a replaced watcher that wakes up (sleep,
  // slow poll) must exit, not take the file back from its successor.
  let claimed = false;
  const writeStatus = () => {
    if (claimed) {
      if (!existsSync(pidFile)) {
        log("exit-stopped");
        process.exit(0);
      }
      const info = readPidFile();
      if (!info) return; // caught mid-write: skip this write
      if (info.pid !== process.pid) {
        log("exit-replaced", { otherPid: info.pid });
        process.exit(0);
      }
    }
    status.heartbeatAt = new Date().toISOString();
    try {
      mkdirSync(path.dirname(pidFile), { recursive: true });
      writeAtomic(pidFile, `${JSON.stringify(status)}\n`);
    } catch {
      /* ignore */
    }
  };
  writeStatus();
  try {
    unlinkSync(watcherSpawnLockPath());
  } catch {
    /* ignore */
  }
  log("start", { codeStamp: stamp, dryRun });

  // Single instance: whoever last wrote the pid file wins. Nothing is sent until that settles,
  // and every send re-checks it, so a racing (or just-woken) loser cannot double-notify.
  await new Promise((r) => setTimeout(r, OWNERSHIP_SETTLE_MS));
  if (!ownsPidFile()) {
    log("exit-lost-lock");
    return;
  }
  claimed = true;

  if (!worker.supports("usage")) {
    log("backend-unsupported", { capability: "usage", error: `The "${worker.backend}" backend reports no usage: wakes carry no usage block and the low-usage pause is off` });
  }
  if (!worker.supports("limits")) {
    log("backend-unsupported", { capability: "limits", error: `The "${worker.backend}" backend can't resume a thread at its usage limit's reset: limit wakes say autoResume false` });
  }

  const stateHolder = readNotifyState();
  if (!stateHolder.state.createdAt) stateHolder.state.createdAt = startedAt;
  // The watcher this one follows: stopped (`watch --stop` kept its record), or killed (its pid file is left).
  const before = previousSeenAt(existing?.pid !== process.pid ? existing : null, readLastWatcher());
  const ownPids = () =>
    [process.pid, readPidFile()?.pid, readPidFile({ pidFile: path.join(dryRunWatchDir(), "watch.pid.json") })?.pid].filter(Number.isInteger);
  const core = createWatcherCore({
    state: stateHolder.state,
    baseline: !stateHolder.exists,
    persist: () => {
      try {
        writeNotifyState(stateHolder.state);
      } catch (e) {
        log("state-write-failed", { error: e?.message });
      }
    },
    readTracked: () => readTrackedThreads(),
    readConfig: () => readNotifyConfig(),
    // Through the bot's connector (lib/notifiers/); the core only builds payloads and decides when.
    post: (entry, payload) => deliverWake(entry, toWake(payload)),
    // Usage left on every wake: read from the provider caches, cached briefly, short timeout.
    usageForWake: worker.supports("usage") ? worker.usage.wakeReader().forWake : undefined,
    log,
    canSend: ownsPidFile,
    dryRun,
    fetchProjection: async (threadId) => {
      try {
        // Bounded as a whole (the RPC's own timeout starts after the ticket request): a hung lookup
        // must not hold a hidden run's end, and so the thread's newer states, forever.
        return await withTimeout(
          (async () => worker.events.projection(threadId))(),
          PROJECTION_LOOKUP_TIMEOUT_MS,
          "projection lookup timed out",
        );
      } catch (e) {
        worker.reset();
        throw e;
      }
    },
    // A wake's result block: a short timeout, as the wake waits for it.
    fetchResultProjection: async (threadId) => {
      try {
        // The RPC's own timeout starts after the ticket request, so bound the whole lookup too.
        return await withTimeout(
          (async () => worker.events.projection(threadId, { timeoutMs: RESULT_LOOKUP_TIMEOUT_MS }))(),
          RESULT_LOOKUP_TIMEOUT_MS + 2000,
          "result lookup timed out",
        );
      } catch (e) {
        worker.reset();
        throw e;
      }
    },
    headCommit: (where) => headCommit(where),
    // Low-usage pause (lib/usage-pause.js): the messages it sends, each recorded in the bot's sent log first.
    dispatchCommand: async (command) => {
      try {
        return await withTimeout(
          (async () => worker.events.dispatch(command))(),
          DISPATCH_TIMEOUT_MS,
          "dispatch timed out",
        );
      } catch (e) {
        worker.reset();
        throw e;
      }
    },
    recordSent: (bot, threadId, messageId) => recordSentMessage(bot, threadId, messageId),
    listProcesses: () => listProcesses(),
    watchJobExits: (recs, onEvent) => watchJobExits(recs, onEvent),
    excludePids: ownPids,
    previousSeenAt: before,
    env: process.env,
    readSent: (threadId) => sentByThread(threadId),
    lastReadAt: (bot, threadId) => lastReadAt(bot, threadId),
    hasSentLog: (bot) => existsSync(botSentLogPath(bot)),
    later: (ms, fn) => setTimeout(fn, ms),
    // Limit auto-resume, on by default (lib/limit-resume.js): the backend resumes a limit-stopped thread at the reset.
    armLimitResume: worker.supports("limits")
      ? async (threadId, opts = {}) => {
          // Given up on (timed out): it must not go out late, after the watcher has moved on.
          let abandoned = false;
          const stillWanted = () => !abandoned && (opts.stillWanted ? opts.stillWanted() : true);
          try {
            return await withTimeout(
              (async () => worker.limits.autoResume(threadId, { ...opts, stillWanted }))(),
              DISPATCH_TIMEOUT_MS,
              "auto-resume timed out",
            );
          } catch (e) {
            abandoned = true;
            // Refusals about the thread itself (not limited, no reset time) say nothing about the session.
            if (e?.code !== "not-limited" && e?.code !== "no-reset-time") worker.reset();
            throw e;
          }
        }
      : undefined,
    readAutoResumeOptOuts: () => readAutoResumeOptOuts(),
    readTakeovers: () => readTakeovers(),
    updateTakeover: (threadId, fn) => {
      try {
        return updateTakeover(threadId, fn);
      } catch (e) {
        // e.g. takeover.json unreadable: log and carry on (the update is retried on a later pass).
        log("takeover-write-failed", { threadId, error: e?.message ?? String(e) });
        return null;
      }
    },
  });

  setInterval(() => {
    status.trackedThreads = core.stats.trackedThreads;
    status.notified = core.stats.notified;
    writeStatus();
  }, HEARTBEAT_MS);

  let evalTimer = null;
  const scheduleEvaluate = () => {
    if (evalTimer) return;
    evalTimer = setTimeout(() => {
      evalTimer = null;
      core.evaluate();
    }, 300);
  };

  let unreachableSince = null;
  const poll = async () => {
    try {
      const shell = await withTimeout((async () => worker.events.snapshot())(), POLL_TIMEOUT_MS, "shell snapshot timed out");
      status.lastPollAt = new Date().toISOString();
      if (status.lastError) log("poll-recovered");
      status.lastError = null;
      unreachableSince = null;
      core.applyHttpSnapshot(shell);
      core.evaluate();
    } catch (e) {
      worker.reset();
      const msg = redactSecrets(e?.message ?? String(e));
      if (status.lastError !== msg) log("poll-failed", { error: msg });
      status.lastError = msg;
      unreachableSince ??= Date.now();
      if (Date.now() - unreachableSince > GIVE_UP_UNREACHABLE_MS) {
        log("exit-t3-unreachable", { minutes: Math.round((Date.now() - unreachableSince) / 60_000) });
        if (ownsPidFile()) {
          recordLastWatcher(status);
          try {
            unlinkSync(pidFile);
          } catch {
            /* ignore */
          }
        }
        process.exit(0);
      }
    }
    status.trackedThreads = core.stats.trackedThreads;
    status.notified = core.stats.notified;
    writeStatus();
  };

  let pollLoop = null;
  // A socket that can't be opened drops the session too (in the backend).
  const stream = worker.events.stream({
    onValues: (values) => {
      status.stream = "connected";
      status.lastEventAt = new Date().toISOString();
      if (core.applyStreamValues(values)) scheduleEvaluate();
    },
    onDrop: () => {
      status.stream = "disconnected";
      // Catch up on what the stream may have missed, then poll fast until it is back.
      pollLoop?.kick();
    },
    onConnectFailed: () => {
      status.stream = "disconnected";
    },
    log,
  });
  pollLoop = createPollLoop({ poll, isConnected: () => stream.connected });

  await pollLoop.start();
  stream.start();
  await new Promise(() => {});
}
