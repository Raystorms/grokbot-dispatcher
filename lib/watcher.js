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
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { redactSecrets } from "./output.js";
import { withTimeout } from "./timeouts.js";
import { botSentLogPath, dryRunWatchDir, watcherLastPath, watcherLogPath, watcherPidPath, watcherSpawnLockPath } from "./paths.js";
import { envName, envValue } from "./env.js";
import { openWorker } from "./backends/index.js";
import { readNotifyConfig } from "./notify-config.js";
import { deliverWake } from "./notify-send.js";
import { toWake } from "./wake-format.js";
import { writeJsonAtomic } from "./json-store.js";
import { isPidAlive } from "./process-util.js";
import { readNotifyState, readTrackedThreads, writeNotifyState } from "./notify-state.js";
import { createWatcherCore } from "./watcher-core.js";
import { createPollLoop } from "./watch-stream.js";
import { recordSentMessage, sentByThread } from "./sent-log.js";
import { readTakeovers, updateTakeover } from "./takeover.js";
import { readAutoResumeOptOuts } from "./limit-resume.js";
import { lastReadAt } from "./thread-read.js";
import { headCommit } from "./wake-result.js";
import { listProcesses, watchJobExits } from "./worktree-jobs.js";
import { dataDir } from "./paths.js";
import { readSettings } from "./settings.js";
import { killOnProcessExit, startTray } from "./tray/index.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.join(HERE, "..", "bin", "grokbot-dispatcher.mjs");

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
/** Rotated logs kept: watch.log.1 (newest) to watch.log.5. */
export const LOG_KEEP = 5;
const LOG_ERROR_MAX = 4000;
/** One shell snapshot (token + request + body); the fetch has none of its own, and a hang here holds the first poll and the stream start. */
const POLL_TIMEOUT_MS = 45_000;

/** Directories of the CLI sources: lib, every folder under it at any depth (connectors, cli/commands), and bin. */
export function codeDirs() {
  const dirs = [];
  const walk = (dir) => {
    dirs.push(dir);
    let sub = [];
    try {
      sub = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory());
    } catch {
      /* ignore */
    }
    for (const d of sub) walk(path.join(dir, d.name));
  };
  walk(HERE);
  return [...dirs, path.dirname(BIN_PATH)];
}

/** Max mtime of the CLI sources (tray helpers included); a pulled update changes it so the old watcher gets replaced. */
export function codeStamp(dirs = codeDirs()) {
  let max = 0;
  for (const dir of dirs) {
    try {
      for (const name of readdirSync(dir)) {
        if (!/\.(m?js|ps1|jxa)$/.test(name)) continue;
        max = Math.max(max, statSync(path.join(dir, name)).mtimeMs);
      }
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
export function isReplaceableBy(info, binPath = BIN_PATH, stamp = codeStamp()) {
  if (!info) return false;
  const sameCheckout = !info.binPath || normPath(info.binPath) === normPath(binPath);
  return sameCheckout && info.codeStamp !== stamp;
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
 * the next one can send a final wake for a thread that ended after it. Never throws.
 */
export function recordLastWatcher(info, deps = {}) {
  if (!info?.pid) return;
  try {
    const file = deps.lastFile ?? watcherLastPath();
    mkdirSync(path.dirname(file), { recursive: true });
    const { pid, startedAt, heartbeatAt, lastEventAt, lastPollAt } = info;
    writeJsonAtomic(file, { pid, startedAt, heartbeatAt, lastEventAt, lastPollAt, stoppedAt: new Date().toISOString() });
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
const sleepMs = (n) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, n);

/**
 * Kills the tray helper a running watcher recorded. On Windows, killing the watcher skips its exit
 * handlers, so whoever kills it (`watch --stop`, a replacing start) kills its helper too. Never throws.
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
    while (isPidAlive(pid, deps) && Date.now() < until) sleepMs(100);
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
    dryRun: info?.dryRun ?? false,
    binPath: info?.binPath ?? null,
    outdated: live.running ? isReplaceableBy(info) : undefined,
    tray: trayStatus(info, live, deps),
    logPath: watcherLogPath(),
  };
}

/**
 * What `watch` prints in every mode: `ok`, `running`, `pid` and the rest of the status as it is after the
 * action, plus `ensure` (a start: whether it spawned a watcher) or `stopped` (a stop: what it stopped).
 */
export function watchReport({ ensure, stopped } = {}, deps = {}) {
  return { ok: true, ...watcherStatus(deps), ...(ensure ? { ensure } : {}), ...(stopped ? { stopped } : {}) };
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
    if (live.running) {
      // Outdated code: replace it. The old process also exits once it sees a new pid in the file.
      try {
        process.kill(info.pid);
      } catch {
        /* ignore */
      }
      killTrayOf(info);
    }
    const pid = spawnWatcherDetached({ ...deps, dryRun });
    return { started: true, pid, reason: live.running ? "outdated" : live.reason, dryRun };
  } catch (e) {
    return { started: false, reason: `error: ${redactSecrets(e?.message ?? String(e))}` };
  }
}

/** `deps.onlyPid`: stop only when the pid file names that watcher (else nothing is touched). */
export function stopWatcher(deps = {}) {
  const info = readPidFile(deps);
  if (deps.onlyPid != null && info?.pid !== deps.onlyPid) return { stopped: false, pid: info?.pid ?? null, wasRunning: false, notOwner: true };
  const live = watcherLiveness(info, Date.now(), deps);
  let killed = false;
  // Called from inside the watcher (the tray's Stop): the caller exits once the record is kept.
  if (live.running && info.pid === process.pid) {
    killed = true;
  } else if (live.running) {
    try {
      process.kill(info.pid);
      killed = true;
    } catch {
      killed = false;
    }
    killTrayOf(info, deps);
  }
  recordLastWatcher(info, deps);
  try {
    unlinkSync(deps.pidFile ?? watcherPidPath());
  } catch {
    /* ignore */
  }
  return { stopped: killed, pid: info?.pid ?? null, wasRunning: live.running };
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

/** Writes the core's pending state on every exit, SIGTERM/SIGINT included (`watch --stop` and a replacing start send one). */
export function flushStateOnExit(core) {
  return killOnProcessExit(() => core.flushPersist());
}

/** One log line. Ids and status stay readable; only free-text error fields are redacted. */
export function formatLogLine(event, fields = {}, nowIso = new Date().toISOString()) {
  const safe = { ...fields };
  // Cut first: an error can carry a whole response body, and redaction time grows with the text.
  if (safe.error != null) safe.error = redactSecrets(String(safe.error).slice(0, LOG_ERROR_MAX));
  return JSON.stringify({ ...safe, at: nowIso, pid: process.pid, event });
}

/** Shift `file.1`..`file.<keep - 1>` up one (the oldest drops off), then `file` becomes `file.1`. */
function rotateLog(file, keep) {
  for (let i = keep - 1; i >= 1; i--) {
    try {
      renameSync(`${file}.${i}`, `${file}.${i + 1}`);
    } catch {
      /* not there yet */
    }
  }
  renameSync(file, `${file}.1`);
}

export function makeLogger(file = watcherLogPath(), { maxBytes = LOG_MAX_BYTES, keep = LOG_KEEP } = {}) {
  return (event, fields = {}) => {
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      try {
        if (statSync(file).size > maxBytes) rotateLog(file, keep);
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
    tray: { running: false, pid: null, reason: "not-started" },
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
  /** Writes the core's pending state (set once the core runs). */
  let flushState = () => {};
  const writeStatusFile = makeStatusWriter(pidFile, { beforeWrite: () => flushState() });
  const writeStatus = ({ heartbeat = false } = {}) => {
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
      writeStatusFile(status, { heartbeat });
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

  // The tray icon (lib/tray/): shows the watcher runs and lets the user stop it. Killed when the watcher exits.
  const tray = startTray({
    dryRun,
    settings: readSettings(),
    dataDir: dataDir(),
    log,
    onChange: (t) => {
      status.tray = t;
      writeStatus();
    },
    // Same path as `watch --stop`, then exit (the pid file is gone, so no successor is disturbed).
    stopWatcher: () => {
      // A replaced watcher's tray (it hasn't noticed yet) must not stop its successor: one read decides.
      const r = stopWatcher({ onlyPid: process.pid });
      if (r.notOwner) {
        log("exit-replaced", { otherPid: r.pid, by: "tray" });
        process.exit(0);
      }
      log("exit-stopped", { by: "tray" });
      process.exit(0);
    },
  });
  status.tray = tray.status();
  writeStatus();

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
    // Not when a successor has taken the pid file (a missing one is `watch --stop`: still this watcher's to write).
    ownsState: () => {
      const info = readPidFile();
      return !info || info.pid === process.pid;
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
  // The core gathers state writes for a moment (see schedulePersist): written before the pid record and on exit.
  flushState = () => core.flushPersist();
  flushStateOnExit(core);

  setInterval(() => {
    status.trackedThreads = core.stats.trackedThreads;
    status.notified = core.stats.notified;
    writeStatus({ heartbeat: true });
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
