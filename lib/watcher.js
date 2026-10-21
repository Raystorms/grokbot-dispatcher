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
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { redactSecrets } from "./output.js";
import { botSentLogPath, watcherLogPath, watcherPidPath, watcherSpawnLockPath } from "./paths.js";
import { resolveToken } from "./token-pick.js";
import { getShellSnapshot } from "./t3-client.js";
import { fetchWebSocketTicket, orchestrationWsUrl } from "./ws-rpc.js";
import { readNotifyConfig } from "./notify-config.js";
import { postNotify } from "./notify-send.js";
import { readNotifyState, readTrackedThreads, writeAtomic, writeNotifyState } from "./notify-state.js";
import { createWatcherCore } from "./watcher-core.js";
import { getThreadProjectionOverWs } from "./thread-control.js";
import { sentByThread } from "./sent-log.js";
import { readTakeovers, updateTakeover } from "./takeover.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.join(HERE, "..", "bin", "t3bot.mjs");

export const HEARTBEAT_MS = 15_000;
export const STALE_AFTER_MS = 90_000;
const POLL_CONNECTED_MS = 60_000;
const POLL_DISCONNECTED_MS = 10_000;
const PING_MS = 20_000;
/** No frame (not even a Pong) for this long: treat the socket as half-open and reconnect. */
const STREAM_SILENT_MS = 3 * PING_MS;
/** T3 unreachable this long: exit; the next t3bot command starts a fresh watcher. */
export const GIVE_UP_UNREACHABLE_MS = 30 * 60_000;
const OWNERSHIP_SETTLE_MS = 1500;
const SPAWN_LOCK_TTL_MS = 15_000;
const LOG_MAX_BYTES = 1_000_000;
const SUBSCRIBE_SHELL_TAG = "orchestration.subscribeShell";

/** Max mtime of the CLI sources; a pulled update changes it so the old watcher gets replaced. */
export function codeStamp() {
  let max = 0;
  for (const dir of [HERE, path.dirname(BIN_PATH)]) {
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
    env: { ...process.env, T3BOT_NO_WATCH: "1" },
  });
  child.unref();
  return child.pid;
}

/**
 * Start the watcher if it is not running (or is running this checkout's outdated code). Never throws.
 * @returns {{ started: boolean, pid?: number, reason?: string }}
 */
export function ensureWatcherRunning(deps = {}) {
  try {
    if (process.env.T3BOT_NO_WATCH === "1" && !deps.force) return { started: false, reason: "disabled" };
    const info = readPidFile(deps);
    const live = watcherLiveness(info, Date.now(), deps);
    if (live.running && !isReplaceableBy(info)) return { started: false, reason: "running", pid: info.pid };
    if (!tryTakeSpawnLock()) return { started: false, reason: "spawn-in-progress" };
    if (live.running) {
      // Outdated code: replace it. The old process also exits once it sees a new pid in the file.
      try {
        process.kill(info.pid);
      } catch {
        /* ignore */
      }
    }
    const pid = spawnWatcherDetached(deps);
    return { started: true, pid, reason: live.running ? "outdated" : live.reason };
  } catch (e) {
    return { started: false, reason: `error: ${redactSecrets(e?.message ?? String(e))}` };
  }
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
  if (safe.error != null) safe.error = redactSecrets(String(safe.error));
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
 * Long-running watcher loop (`t3bot watch --run [--dry-run]`).
 * Live updates: WebSocket `orchestration.subscribeShell` (Effect RPC stream: Chunk frames, client Acks).
 * Safety net + catch-up: `GET /api/orchestration/shell` on start and every poll interval.
 */
export async function runWatcher({ dryRun = false } = {}) {
  const log = makeLogger();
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

  const stateHolder = readNotifyState();
  if (!stateHolder.state.createdAt) stateHolder.state.createdAt = startedAt;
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
    post: (entry, payload) => postNotify(entry, payload),
    log,
    canSend: ownsPidFile,
    dryRun,
    fetchProjection: async (threadId) => {
      try {
        return await getThreadProjectionOverWs(await getToken(), threadId);
      } catch (e) {
        token = null;
        throw e;
      }
    },
    readSent: (threadId) => sentByThread(threadId),
    hasSentLog: (bot) => existsSync(botSentLogPath(bot)),
    later: (ms, fn) => setTimeout(fn, ms),
    readTakeovers: () => readTakeovers(),
    updateTakeover: (threadId, fn) => updateTakeover(threadId, fn),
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

  // A verified token is reused until a request fails (resolveToken probes every bot token).
  let token = null;
  const getToken = async () => (token ??= (await resolveToken({})).token);

  let unreachableSince = null;
  const poll = async () => {
    try {
      const shell = await getShellSnapshot(await getToken());
      status.lastPollAt = new Date().toISOString();
      if (status.lastError) log("poll-recovered");
      status.lastError = null;
      unreachableSince = null;
      core.applyHttpSnapshot(shell);
      core.evaluate();
    } catch (e) {
      token = null;
      const msg = redactSecrets(e?.message ?? String(e));
      if (status.lastError !== msg) log("poll-failed", { error: msg });
      status.lastError = msg;
      unreachableSince ??= Date.now();
      if (Date.now() - unreachableSince > GIVE_UP_UNREACHABLE_MS) {
        log("exit-t3-unreachable", { minutes: Math.round((Date.now() - unreachableSince) / 60_000) });
        if (ownsPidFile()) {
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

  let streamConnected = false;
  const connectStream = async () => {
    let ws;
    try {
      const { ticket, baseUrl } = await fetchWebSocketTicket(await getToken());
      ws = new WebSocket(orchestrationWsUrl(baseUrl, ticket));
    } catch {
      token = null;
      status.stream = "disconnected";
      setTimeout(connectStream, POLL_DISCONNECTED_MS * 3);
      return;
    }
    let ping = null;
    let lastFrameAt = Date.now();
    let done = false;
    const dropAndReconnect = (reason) => {
      if (done) return;
      done = true;
      if (ping) clearInterval(ping);
      if (streamConnected) log("stream-closed", { reason });
      streamConnected = false;
      status.stream = "disconnected";
      setTimeout(connectStream, POLL_DISCONNECTED_MS);
    };
    ws.onopen = () => {
      lastFrameAt = Date.now();
      ws.send(JSON.stringify({ _tag: "Request", id: "1", tag: SUBSCRIBE_SHELL_TAG, payload: {}, headers: [] }));
      ping = setInterval(() => {
        if (Date.now() - lastFrameAt > STREAM_SILENT_MS) {
          try {
            ws.close();
          } catch {
            /* ignore */
          }
          dropAndReconnect("silent");
          return;
        }
        try {
          ws.send(JSON.stringify({ _tag: "Ping" }));
        } catch {
          /* ignore */
        }
      }, PING_MS);
    };
    ws.onmessage = (event) => {
      lastFrameAt = Date.now();
      let msg;
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (msg._tag === "Chunk" && String(msg.requestId) === "1") {
        try {
          ws.send(JSON.stringify({ _tag: "Ack", requestId: msg.requestId }));
        } catch {
          /* ignore */
        }
        if (!streamConnected) {
          streamConnected = true;
          status.stream = "connected";
          log("stream-connected");
        }
        status.lastEventAt = new Date().toISOString();
        if (core.applyStreamValues(msg.values)) scheduleEvaluate();
      } else if (msg._tag === "Exit" && String(msg.requestId) === "1") {
        log("stream-exit", { exit: msg.exit?._tag ?? null });
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        dropAndReconnect("exit");
      }
    };
    ws.onerror = () => {};
    ws.onclose = () => dropAndReconnect("closed");
  };

  await poll();
  connectStream();
  const loop = async () => {
    await poll();
    setTimeout(loop, streamConnected ? POLL_CONNECTED_MS : POLL_DISCONNECTED_MS);
  };
  setTimeout(loop, POLL_DISCONNECTED_MS);
  await new Promise(() => {});
}
