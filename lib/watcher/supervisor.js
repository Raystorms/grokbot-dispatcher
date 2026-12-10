// Over 400 lines: the pid record, lazy start, replacement, stop and the tray helper all read and write the same pid,
// last-watcher and spawn-lock files under the same liveness rules; split, each would need those again.
/**
 * Supervising the watcher from outside it: the pid record (liveness, status, last watcher), lazy start and
 * replacement of outdated code, stop (and the watcher's side of it), and the tray helper a killed watcher leaves.
 */
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync, openSync, closeSync, utimesSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { redactedError } from "../redact.js";
import { DEFAULT_BACKEND } from "../backend/default.js";
import { dryRunWatchDir, watchDir, watcherLastPath, watcherLogPath, watcherPidPath, watcherSpawnLockPath } from "../paths.js";
import { envName, envValue } from "../env.js";
import { readJsonSafe, sleepSync, writeJsonAtomic } from "../json-store.js";
import { storeSummary } from "../state/thread-store.js";
import { isPidAlive, killOnProcessExit } from "../process-util.js";
import { codedError } from "../coded-error.js";

const LIB = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
export const BIN_PATH = path.join(LIB, "..", "bin", "grokbot-dispatcher.mjs");

export const STALE_AFTER_MS = 90_000;
export const SPAWN_LOCK_TTL_MS = 15_000;

/** `[dir, entries]` for each of `dirs` (with `deep`, and every folder under them), each directory read once. */
function readDirs(dirs, deep) {
  return dirs.flatMap((dir) => {
    let entries = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      /* ignore */
    }
    return [[dir, entries], ...(deep ? readDirs(entries.filter((e) => e.isDirectory()).map((e) => path.join(dir, e.name)), true) : [])];
  });
}

/** The CLI sources: lib, every folder under it at any depth (connectors, cli/commands), and bin. */
const readCode = () => [...readDirs([LIB], true), ...readDirs([path.dirname(BIN_PATH)], false)];

export const codeDirs = () => readCode().map(([dir]) => dir);

/** Max mtime of the CLI sources (tray helpers included); a pulled update changes it so the old watcher gets replaced. */
export function codeStamp(dirs) {
  let max = 0;
  for (const [dir, entries] of dirs ? readDirs(dirs, false) : readCode()) {
    try {
      for (const { name } of entries) if (/\.(m?js|ps1|jxa)$/.test(name)) max = Math.max(max, statSync(path.join(dir, name)).mtimeMs);
    } catch {
      /* ignore */
    }
  }
  return Math.round(max);
}

function normPath(p) {
  const r = path.resolve(p);
  return process.platform === "win32" ? r.toLowerCase() : r;
}

/**
 * Whether this checkout may replace a running watcher as outdated. Only the same checkout
 * replaces its own watcher: a watcher from another checkout (e.g. a bot's worktree) is left
 * alone, otherwise two checkouts kill each other's watcher on every command.
 * Pid files from before binPath was recorded count as this checkout's.
 */
export function isReplaceableBy(info, binPath = BIN_PATH, stamp) {
  if (!info) return false;
  const sameCheckout = !info.binPath || normPath(info.binPath) === normPath(binPath);
  // The stamp reads every source file: only a watcher of this checkout needs it.
  return sameCheckout && info.codeStamp !== (stamp ?? codeStamp());
}

export function readPidFile(deps = {}) {
  return readJsonSafe(deps.pidFile ?? watcherPidPath(), () => null);
}

/**
 * Keep what a watcher that is going away had seen (its pid record: last poll, last stream event), so
 * the next one can send a final wake for a thread that ended after it. Never throws.
 */
export function recordLastWatcher(info, deps = {}) {
  if (!info?.pid) return;
  try {
    const file = deps.lastFile ?? watcherLastPath();
    mkdirSync(path.dirname(file), { recursive: true });
    const { pid, startedAt, heartbeatAt, lastEventAt, lastPollAt } = info;
    // The backend its own fields are about, when not the default one (see seenByBackend).
    const backend = typeof info.backend === "string" ? info.backend : null;
    // Each other backend's lane (runtime.js): when it last heard from its backend.
    const backends = info.backends && typeof info.backends === "object"
      ? Object.fromEntries(Object.entries(info.backends).map(([name, b]) => [name, { lastEventAt: b?.lastEventAt ?? null, lastPollAt: b?.lastPollAt ?? null }]))
      : null;
    writeJsonAtomic(file, { pid, startedAt, heartbeatAt, lastEventAt, lastPollAt, ...(backend ? { backend } : {}), ...(backends ? { backends } : {}), stoppedAt: new Date().toISOString() });
  } catch {
    /* best effort */
  }
}

/**
 * What a watcher's record (pid record or watch.last.json) says one backend's lane last saw: the record's own
 * fields for the backend that watcher had selected (`backend`; a record without one: the default backend's),
 * else that backend's entry under `backends`. For previousSeenAt, so a lane never takes another backend's times.
 */
export function seenByBackend(record, name) {
  if (!record || typeof record !== "object") return null;
  if ((typeof record.backend === "string" ? record.backend : DEFAULT_BACKEND) === name) return record;
  return record.backends?.[name] ?? null;
}

export function readLastWatcher(deps = {}) {
  return readJsonSafe(deps.lastFile ?? watcherLastPath(), () => null);
}

/** When a previous watcher last heard from T3, from its pid record(s); null when unknown. */
export function previousSeenAt(...infos) {
  const times = infos.flatMap((i) => [i?.lastEventAt, i?.lastPollAt]).map((v) => Date.parse(v ?? "")).filter(Number.isFinite);
  return times.length ? new Date(Math.max(...times)).toISOString() : null;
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

/** The tray as `watch --status` shows it: what the running watcher recorded, checked against its pid. */
export function trayStatus(info, live, deps = {}) {
  if (!live?.running) return { running: false, pid: null, reason: "watcher-not-running" };
  const tray = info?.tray;
  // A watcher from before the tray existed records none.
  if (!tray || typeof tray !== "object") return { running: false, pid: null, reason: "unknown" };
  if (tray.running && !isPidAlive(tray.pid, deps)) return { running: false, pid: tray.pid ?? null, reason: "process-gone" };
  return { running: Boolean(tray.running), pid: tray.pid ?? null, reason: tray.running ? null : (tray.reason ?? null) };
}

/** Windows: how long `killTrayOf` waits for the tray helper to exit by itself. */
export const TRAY_SELF_EXIT_MS = 3000;

/**
 * Kills the tray helper a running watcher recorded. Killing the watcher skips its exit handlers on
 * Windows, so whoever has to kill it (a stop or replacing start it didn't answer, see endWatcher) kills
 * its helper too. Never throws.
 * Best effort: a helper respawned after `info` was read is missed, and a pid freed and reused in
 * between could be hit (as with the watcher's own pid). The helpers therefore also exit on their own
 * once the watcher pid they were given is gone.
 */
export function killTrayOf(info, deps = {}) {
  const pid = info?.tray?.running ? info.tray.pid : null;
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  // Windows: a killed helper can't remove its icon (a ghost stays until hovered). The watcher was
  // killed first, so the helper removes it and exits by itself within about a second; it is killed
  // only if it is still there after TRAY_SELF_EXIT_MS.
  if ((deps.platform ?? process.platform) === "win32") {
    const until = Date.now() + (deps.trayExitMs ?? TRAY_SELF_EXIT_MS);
    while (isPidAlive(pid, deps) && Date.now() < until) sleepSync(100);
    if (!isPidAlive(pid, deps)) return true;
  }
  try {
    (deps.kill ?? process.kill.bind(process))(pid);
    return true;
  } catch {
    return false;
  }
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
    auth: info?.auth ?? null,
    ...(typeof info?.backend === "string" ? { backend: info.backend } : {}),
    // Each other backend's lane, when the watcher runs one (the fields above are the selected backend's; the counts are all lanes').
    ...(info?.backends && typeof info.backends === "object" ? { backends: info.backends } : {}),
    dryRun: info?.dryRun ?? false,
    binPath: info?.binPath ?? null,
    outdated: live.running ? isReplaceableBy(info) : undefined,
    tray: trayStatus(info, live, deps),
    // The tray's last Update (lib/watcher/self-update.js), while this watcher runs.
    update: live.running ? (info?.update ?? null) : null,
    logPath: watcherLogPath(),
  };
}

/**
 * Tracked threads per backend: `active` (the ones the watcher looks after) and `settled` (its Settled section, the
 * thread store's Settled threads, lib/state/thread-store.js). From the store, so it is there whether or not a
 * watcher runs.
 * @returns {Record<string, { active: number, settled: number }>}
 */
export function threadCounts(deps = {}) {
  try {
    return (deps.summary ?? storeSummary)().byBackend;
  } catch {
    return {};
  }
}

/**
 * What `watch` prints in every mode: `ok`, `running`, `pid` and the rest of the status as it is after the
 * action, `threads` (active and settled per backend, threadCounts), plus `ensure` (a start: whether it spawned a watcher),
 * `stopped` (a stop: what it stopped) or `restarted` (a restart: old and new pid and HEAD, restartWatcher).
 */
export function watchReport({ ensure, stopped, restarted } = {}, deps = {}) {
  return {
    ok: true,
    ...watcherStatus(deps),
    threads: threadCounts(deps),
    ...(ensure ? { ensure } : {}),
    ...(stopped ? { stopped } : {}),
    ...(restarted ? { restarted } : {}),
  };
}

function tryTakeSpawnLock(file = watcherSpawnLockPath()) {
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

function releaseSpawnLock(file = watcherSpawnLockPath()) {
  try {
    unlinkSync(file);
  } catch {
    /* ignore */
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
    env: { ...process.env, [envName("NO_WATCH")]: "1" },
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
    // Outdated code: ended (its pending state written) before the new one starts and reads the state file.
    if (live.running) endWatcher(info, deps);
    const pid = spawnWatcherDetached({ ...deps, dryRun });
    return { started: true, pid, reason: live.running ? "outdated" : live.reason, dryRun };
  } catch (e) {
    return { started: false, reason: `error: ${redactedError(e)}` };
  }
}

/** How often a running watcher looks whether it was asked to stop (its pid record removed). */
export const STOP_CHECK_MS = 250;
/** How long a stop waits for the watcher to exit by itself before it kills it. */
export const STOP_WAIT_MS = 2000;

function removePidFile(deps, onlyPid) {
  const file = deps.pidFile ?? watcherPidPath();
  if (onlyPid != null && readPidFile(deps)?.pid !== onlyPid) return;
  try {
    unlinkSync(file);
  } catch {
    /* ignore */
  }
}

/**
 * Ends a running watcher that is not this process, the same way on every OS: its record is kept, its pid
 * record removed, and the watcher, which looks for that every STOP_CHECK_MS (`exitWhenStopped`), exits
 * through process.exit, so its exit handlers write its pending state and stop its tray helper. The caller
 * holds the spawn lock meanwhile, so no lazy start takes the pid file (and the state) before it has. One
 * still running after STOP_WAIT_MS (hung) is killed, with its tray helper, and so is one at once whose
 * record doesn't say it looks for a stop (`stopCheckMs`: started from older code); a kill on Windows runs
 * no exit handler, so up to PERSIST_COALESCE_MS of gathered state is lost there.
 * @returns {boolean} whether the watcher is gone (it exited, or the kill went through)
 */
function endWatcher(info, deps = {}) {
  recordLastWatcher(info, deps);
  // Only its own record: a start already under way may have put a successor's there meanwhile.
  removePidFile(deps, info.pid);
  const alive = () => isPidAlive(info.pid, deps);
  const until = Date.now() + (Number.isFinite(info.stopCheckMs) ? (deps.stopWaitMs ?? STOP_WAIT_MS) : 0);
  while (alive() && Date.now() < until) {
    sleepSync(50);
    // Written again by a status write that had checked for the file just before it went: removed again.
    removePidFile(deps, info.pid);
  }
  if (!alive()) return true;
  let killed = false;
  try {
    (deps.kill ?? process.kill.bind(process))(info.pid);
    killed = true;
  } catch {
    /* gone meanwhile, or not ours to kill */
  }
  killTrayOf(info, deps);
  // It may have written its record again between its last look and the removal: once it is gone, that one goes too.
  removePidFile(deps, info.pid);
  return killed || !alive();
}

/** `deps.onlyPid`: stop only when the pid file names that watcher (else nothing is touched). */
export function stopWatcher(deps = {}) {
  const info = readPidFile(deps);
  if (deps.onlyPid != null && info?.pid !== deps.onlyPid) return { stopped: false, pid: info?.pid ?? null, wasRunning: false, notOwner: true };
  const live = watcherLiveness(info, Date.now(), deps);
  let stopped = false;
  if (live.running && info.pid === process.pid) {
    // Called from inside the watcher (the tray's Stop): the caller exits once the record is kept.
    stopped = true;
    recordLastWatcher(info, deps);
    removePidFile(deps, process.pid);
  } else if (live.running) {
    // While it is going, a thread command must not start a successor that takes the pid file (and so the
    // state file) before it has written its own. A start already under way keeps the lock, and wins.
    const locked = (deps.tryTakeSpawnLock ?? tryTakeSpawnLock)();
    stopped = endWatcher(info, deps);
    if (locked) (deps.releaseSpawnLock ?? releaseSpawnLock)();
  } else {
    recordLastWatcher(info, deps);
    // A dead watcher's record (or an unreadable one): not one a start has written since.
    removePidFile(deps, info?.pid);
  }
  return { stopped, pid: info?.pid ?? null, wasRunning: live.running };
}

/**
 * Run `fn({ watcherStopped, keepAlive })` with the watcher stopped (and a dry-run one in its own folder too) and
 * no lazy start possible meanwhile: the spawn lock is held throughout, and `fn` calls `keepAlive()` between its
 * steps so the lock never looks abandoned (SPAWN_LOCK_TTL_MS). For a change to state files a running watcher keeps
 * in memory and would write back (`bot migrate`). The next thread command starts it again. A start already under
 * way holds the lock: throws `watcher-starting` (try again in a moment).
 */
export function withWatcherStopped(fn, deps = {}) {
  // The real watcher's folder, and the dry run's when it has its own (`watch --dry-run`): each one's spawn lock is
  // held, so neither can start meanwhile.
  const dirs = deps.watchDirs ?? [...new Set([watchDir(), dryRunWatchDir()])];
  const locks = dirs.map((dir) => path.join(dir, path.basename(watcherSpawnLockPath())));
  const taken = [];
  for (const lock of locks) {
    if (!(deps.tryTakeSpawnLock ?? tryTakeSpawnLock)(lock)) {
      for (const held of taken) (deps.releaseSpawnLock ?? releaseSpawnLock)(held);
      throw codedError("The watcher is starting right now; try again in a few seconds", "watcher-starting");
    }
    taken.push(lock);
  }
  try {
    let stopped = false;
    for (const dir of dirs) {
      const own = deps.watchDirs || dir !== watchDir() ? { pidFile: path.join(dir, "watch.pid.json"), lastFile: path.join(dir, "watch.last.json") } : {};
      const d = { ...deps, ...own };
      const info = readPidFile(d);
      const live = watcherLiveness(info, Date.now(), d);
      if (!live.running || info.pid === process.pid) continue;
      if (!endWatcher(info, d)) throw new Error(`The watcher (pid ${info.pid}) could not be stopped; stop it with \`watch --stop\` and try again`);
      stopped = true;
    }
    const keepAlive = deps.touchSpawnLock ?? (() => {
      const now = new Date();
      for (const lock of taken) {
        try {
          utimesSync(lock, now, now);
        } catch {
          /* gone: nothing to keep */
        }
      }
    });
    return fn({ watcherStopped: stopped, keepAlive });
  } finally {
    for (const lock of taken) (deps.releaseSpawnLock ?? releaseSpawnLock)(lock);
  }
}

/**
 * The watcher's side of a stop: once its pid record is gone (`watch --stop`, a replacing start, see
 * endWatcher), it exits through process.exit, which writes its pending state (flushStateOnExit). If `canExit`
 * returns false (e.g. a merge-result wake POST is in flight and about to record itself delivered), it waits for
 * the next tick so the in-flight delivery finishes before exiting. Returns the remover.
 */
export function exitWhenStopped({ pidFile, log = () => {}, everyMs = STOP_CHECK_MS, canExit = () => true }) {
  const timer = setInterval(() => {
    if (existsSync(pidFile)) return;
    if (!canExit()) return;
    log("exit-stopped");
    process.exit(0);
  }, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

/**
 * Writes the watcher's pid record when it changed. A heartbeat always writes (`heartbeatAt` is what says
 * the watcher runs); any other call writes only when more than the clock fields changed (the tray reads
 * the file), else the next heartbeat carries them. `beforeWrite` runs right before each write (the
 * watcher writes its pending state there: a restart trusts what the pid record says was seen).
 * @returns {(status: object, opts?: { heartbeat?: boolean }) => boolean} whether it wrote
 */
export function makeStatusWriter(file, { write = writeJsonAtomic, beforeWrite } = {}) {
  let written = null;
  return (status, { heartbeat = false } = {}) => {
    const { heartbeatAt, lastPollAt, lastEventAt, ...rest } = status;
    const key = JSON.stringify(rest);
    if (!heartbeat && key === written) return false;
    beforeWrite?.();
    mkdirSync(path.dirname(file), { recursive: true });
    write(file, status);
    written = key;
    return true;
  };
}

/**
 * Writes the core's pending state on every exit through process.exit (a stop, see exitWhenStopped) and on
 * SIGTERM/SIGINT; a kill on Windows runs no handler. Once a successor has taken the pid file (`exit-replaced`)
 * the core drops it instead (its `ownsState`): written over the successor's file, it would undo its records.
 * Returns the remover.
 */
export function flushStateOnExit(core) {
  return killOnProcessExit(() => core.flushPersist());
}
