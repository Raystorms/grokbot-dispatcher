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
import { watcherLogPath, watcherPidPath, watcherSpawnLockPath } from "./paths.js";
import { resolveToken } from "./token-pick.js";
import { getShellSnapshot } from "./t3-client.js";
import { fetchWebSocketTicket, orchestrationWsUrl } from "./ws-rpc.js";
import { findBotConfig, readNotifyConfig } from "./notify-config.js";
import { postNotify } from "./notify-send.js";
import {
  planNotifications,
  readNotifyState,
  readTrackedThreads,
  writeAtomic,
  writeNotifyState,
} from "./notify-state.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.join(HERE, "..", "bin", "t3bot.mjs");

export const HEARTBEAT_MS = 15_000;
export const STALE_AFTER_MS = 90_000;
const POLL_CONNECTED_MS = 60_000;
const POLL_DISCONNECTED_MS = 10_000;
const PING_MS = 20_000;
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
    outdated: live.running ? info?.codeStamp !== codeStamp() : undefined,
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
  const child = spawnImpl(process.execPath, [BIN_PATH, "watch", "--run"], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: { ...process.env, T3BOT_NO_WATCH: "1" },
  });
  child.unref();
  return child.pid;
}

/**
 * Start the watcher if it is not running (or is running outdated code). Never throws.
 * @returns {{ started: boolean, pid?: number, reason?: string }}
 */
export function ensureWatcherRunning(deps = {}) {
  try {
    if (process.env.T3BOT_NO_WATCH === "1" && !deps.force) return { started: false, reason: "disabled" };
    const info = readPidFile(deps);
    const live = watcherLiveness(info, Date.now(), deps);
    if (live.running && info.codeStamp === codeStamp()) return { started: false, reason: "running", pid: info.pid };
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

export function makeLogger(file = watcherLogPath()) {
  return (event, fields = {}) => {
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      try {
        if (statSync(file).size > LOG_MAX_BYTES) renameSync(file, `${file}.1`);
      } catch {
        /* no file yet */
      }
      const line = JSON.stringify({ at: new Date().toISOString(), pid: process.pid, event, ...fields });
      appendFileSync(file, `${redactSecrets(line)}\n`, "utf8");
    } catch {
      /* logging must never crash the watcher */
    }
  };
}

/**
 * Long-running watcher loop (`t3bot watch --run`).
 * Live updates: WebSocket `orchestration.subscribeShell` (Effect RPC stream: Chunk frames, client Acks).
 * Safety net + catch-up: `GET /api/orchestration/shell` on start and every poll interval.
 */
export async function runWatcher() {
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
    heartbeatAt: startedAt,
    stream: "connecting",
    trackedThreads: 0,
    lastEventAt: null,
    lastPollAt: null,
    notified: 0,
    lastError: null,
  };

  const existing = readPidFile();
  const live = watcherLiveness(existing);
  if (live.running && existing.pid !== process.pid && existing.codeStamp === stamp) {
    log("exit-duplicate", { otherPid: existing.pid });
    return;
  }

  const writeStatus = () => {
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
  log("start", { codeStamp: stamp });

  // Single instance: whoever last wrote the pid file wins; others exit.
  const ownsPidFile = () => readPidFile()?.pid === process.pid;
  setTimeout(() => {
    if (!ownsPidFile()) {
      log("exit-lost-lock");
      process.exit(0);
    }
  }, 1500).unref();
  setInterval(() => {
    if (!ownsPidFile() && readPidFile() !== null) {
      log("exit-replaced");
      process.exit(0);
    }
    if (readPidFile() === null) {
      log("exit-stopped");
      process.exit(0);
    }
    writeStatus();
  }, HEARTBEAT_MS);

  const liveById = new Map();
  const inFlight = new Set();
  const stateHolder = readNotifyState();
  let baselinePending = !stateHolder.exists;
  if (baselinePending) stateHolder.state.createdAt = startedAt;

  const persist = () => {
    try {
      writeNotifyState(stateHolder.state);
    } catch (e) {
      log("state-write-failed", { error: e?.message });
    }
  };

  let evalTimer = null;
  const scheduleEvaluate = () => {
    if (evalTimer) return;
    evalTimer = setTimeout(() => {
      evalTimer = null;
      evaluate();
    }, 300);
  };

  let haveSnapshot = false;
  const evaluate = () => {
    // Never baseline against an empty view (T3 down): that would turn old completions into a flood later.
    if (!haveSnapshot) return;
    const tracked = readTrackedThreads();
    status.trackedThreads = tracked.length;
    const config = readNotifyConfig();
    const { send, record } = planNotifications({
      tracked,
      liveById,
      state: stateHolder.state,
      baseline: baselinePending,
      isConfigured: (bot) => Boolean(findBotConfig(config, bot)),
    });
    const recorded = Object.keys(record);
    if (baselinePending) {
      baselinePending = false;
      log("baseline", { threads: recorded.length });
    }
    for (const id of recorded) {
      stateHolder.state.threads[id] = record[id];
      if (record[id].outcome === "no-config") {
        log("skip-no-config", { bot: record[id].bot, threadId: id, status: record[id].status });
      }
    }
    if (recorded.length) persist();
    writeStatus();
    for (const item of send) {
      const flightKey = `${item.threadId}|${item.key}`;
      if (inFlight.has(flightKey)) continue;
      inFlight.add(flightKey);
      const entry = findBotConfig(config, item.bot);
      postNotify(entry, item.payload)
        .then((res) => {
          log(res.ok ? "notified" : "notify-failed", {
            bot: item.bot,
            threadId: item.threadId,
            status: item.payload.status,
            http: res.status ?? null,
            attempts: res.attempts,
            ...(res.ok ? {} : { error: res.error, permanent: Boolean(res.permanent) }),
          });
          if (res.ok || res.permanent) {
            stateHolder.state.threads[item.threadId] = {
              bot: item.bot,
              key: item.key,
              status: item.payload.status,
              at: new Date().toISOString(),
              outcome: res.ok ? "notified" : `rejected-${res.status}`,
            };
            if (res.ok) status.notified++;
            persist();
          }
          // Transient failure: state stays unrecorded, so the next poll retries.
        })
        .finally(() => inFlight.delete(flightKey));
    }
  };

  const applySnapshot = (snapshot) => {
    haveSnapshot = true;
    liveById.clear();
    for (const t of snapshot?.threads ?? []) liveById.set(t.id, t);
    scheduleEvaluate();
  };

  const poll = async () => {
    try {
      const { token } = await resolveToken({});
      const shell = await getShellSnapshot(token);
      status.lastPollAt = new Date().toISOString();
      status.lastError = null;
      applySnapshot(shell);
    } catch (e) {
      const msg = redactSecrets(e?.message ?? String(e));
      if (status.lastError !== msg) log("poll-failed", { error: msg });
      status.lastError = msg;
    }
  };

  let streamConnected = false;
  const connectStream = async () => {
    let ws;
    try {
      const { token } = await resolveToken({});
      const { ticket, baseUrl } = await fetchWebSocketTicket(token);
      ws = new WebSocket(orchestrationWsUrl(baseUrl, ticket));
    } catch (e) {
      status.stream = "disconnected";
      setTimeout(connectStream, POLL_DISCONNECTED_MS * 3);
      return;
    }
    let ping = null;
    ws.onopen = () => {
      ws.send(JSON.stringify({ _tag: "Request", id: "1", tag: SUBSCRIBE_SHELL_TAG, payload: {}, headers: [] }));
      ping = setInterval(() => {
        try {
          ws.send(JSON.stringify({ _tag: "Ping" }));
        } catch {
          /* ignore */
        }
      }, PING_MS);
    };
    ws.onmessage = (event) => {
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
        for (const item of msg.values ?? []) {
          if (item?.kind === "snapshot") {
            applySnapshot(item.snapshot);
          } else if (item?.kind === "thread.updated" && item.thread?.id) {
            if (item.location === "archive") liveById.delete(item.thread.id);
            else liveById.set(item.thread.id, item.thread);
            scheduleEvaluate();
          } else if (item?.kind === "thread.removed" && item.threadId) {
            liveById.delete(item.threadId);
          }
        }
      } else if (msg._tag === "Exit" && String(msg.requestId) === "1") {
        log("stream-exit", { exit: msg.exit?._tag ?? null });
        try {
          ws.close();
        } catch {
          /* ignore */
        }
      }
    };
    ws.onerror = () => {};
    ws.onclose = () => {
      if (ping) clearInterval(ping);
      if (streamConnected) log("stream-closed");
      streamConnected = false;
      status.stream = "disconnected";
      setTimeout(connectStream, POLL_DISCONNECTED_MS);
    };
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
