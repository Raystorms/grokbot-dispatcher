import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { envName } from "../env.js";
import { validateHeaderName } from "../notifiers/grokbot.js";
import { writeAtomic } from "../json-store.js";
import { setupUiPath, watcherLogPath } from "../paths.js";
import { isPidAlive, makeLogger } from "../watcher.js";
import { createSetupActions } from "./actions.js";
import { ABSOLUTE_MS, createSetupServer } from "./server.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.join(HERE, "..", "..", "bin", "grokbot-dispatcher.mjs");

/** How long `setup ui` waits for the hidden server to report its port. */
const HANDSHAKE_TIMEOUT_MS = 15_000;
const MAX_TIMEOUT_MIN = 120;
/** One `setup ui` at a time: a launch holds `setup-ui.json.lock` until its server has answered. */
const LAUNCH_LOCK_WAIT_MS = HANDSHAKE_TIMEOUT_MS + 5_000;
const LAUNCH_LOCK_STALE_MS = HANDSHAKE_TIMEOUT_MS + 15_000;
const PING_TIMEOUT_MS = 2_000;

/** `--timeout <min>`: whole minutes, 1-120; default 30. */
export function parseTimeoutMinutes(raw) {
  if (raw === undefined || raw === null) return ABSOLUTE_MS / 60_000;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_TIMEOUT_MIN) throw new Error(`--timeout must be whole minutes, 1-${MAX_TIMEOUT_MIN}`);
  return n;
}

/** The terminal fallback the bot can offer when the page can't be used. */
export function fallbackCommand(bot) {
  return `grokbot-dispatcher notify set --bot ${bot ?? "<name>"}`;
}

export function readSetupUiRecord(deps = {}) {
  const file = deps.recordFile ?? setupUiPath();
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** `{ pid, port, mode, startedAt, expiresAt }`: never the link or its token. */
export function writeSetupUiRecord(record, deps = {}) {
  const file = deps.recordFile ?? setupUiPath();
  mkdirSync(path.dirname(file), { recursive: true });
  const { pid, port, mode, startedAt, expiresAt } = record;
  writeAtomic(file, `${JSON.stringify({ pid, port, mode, startedAt, expiresAt })}\n`);
}

/** Remove the record if it is still `pid`'s (a newer server may have written its own meanwhile). */
export function removeSetupUiRecord(pid, deps = {}) {
  const file = deps.recordFile ?? setupUiPath();
  try {
    if (pid === undefined || readSetupUiRecord(deps)?.pid === pid) unlinkSync(file);
  } catch {
    /* already gone */
  }
}

/**
 * Whether the server in `record` still runs: its port answers `/ping` with the same pid and start time.
 * A pid alone could have been reused by another program after the server died.
 */
export async function pingSetupUi(record, deps = {}) {
  if (!Number.isInteger(record?.port) || !Number.isInteger(record?.pid)) return false;
  try {
    const res = await (deps.fetch ?? fetch)(`http://127.0.0.1:${record.port}/ping`, { signal: AbortSignal.timeout(deps.pingTimeoutMs ?? PING_TIMEOUT_MS) });
    const body = await res.json();
    return body?.app === "grokbot-dispatcher-setup" && body.pid === record.pid && body.startedAt === record.startedAt;
  } catch {
    return false;
  }
}

/**
 * Stop the running setup page, if any. Only a server that answers on its port as itself is killed; a
 * record past its end time, or whose server is gone, is just removed.
 */
export async function stopSetupUi(deps = {}) {
  const record = readSetupUiRecord(deps);
  const nowMs = (deps.now ?? Date.now)();
  const kill = deps.kill ?? process.kill.bind(process);
  const current = Boolean(record?.pid) && Date.parse(record.expiresAt ?? "") > nowMs;
  const wasRunning = current && isPidAlive(record.pid, deps) && (await (deps.ping ?? pingSetupUi)(record, deps));
  let stopped = false;
  if (wasRunning) {
    try {
      kill(record.pid);
      stopped = true;
    } catch {
      stopped = false;
    }
  }
  if (record) removeSetupUiRecord(undefined, deps);
  return { stopped, pid: record?.pid ?? null, wasRunning };
}

/**
 * How to open `url` in the user's browser, or `{ skip }` when there is no local desktop to open it on:
 * over SSH, or on Linux with no display.
 */
export function browserOpener(url, { platform = process.platform, env = process.env } = {}) {
  if (env.SSH_CONNECTION) return { skip: "ssh" };
  if (platform === "win32") return { cmd: "explorer.exe", args: [url] };
  if (platform === "darwin") return { cmd: "open", args: [url] };
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) return { skip: "no-display" };
  return { cmd: "xdg-open", args: [url] };
}

function openBrowser(url, deps = {}) {
  const how = browserOpener(url, deps);
  if (how.skip) return { opened: false, openSkipped: how.skip };
  try {
    const child = (deps.spawn ?? spawn)(how.cmd, how.args, { detached: true, stdio: "ignore", windowsHide: true });
    child.on?.("error", () => {});
    child.unref?.();
    return { opened: true };
  } catch {
    return { opened: false, openSkipped: "failed" };
  }
}

/** The first stdout line of the hidden server: `{ port, token, expiresAt }`. */
function readHandshake(child, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buf = "";
    let done = false;
    const finish = (err, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error("The setup page did not start in time")), timeoutMs);
    child.stdout.setEncoding?.("utf8");
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl === -1) {
        if (buf.length > 4096) finish(new Error("The setup page sent an unexpected answer"));
        return;
      }
      try {
        const hello = JSON.parse(buf.slice(0, nl));
        if (!Number.isInteger(hello?.port) || !/^[0-9a-f]{64}$/.test(hello?.token ?? "")) throw new Error("bad handshake");
        finish(null, hello);
      } catch {
        finish(new Error("The setup page sent an unexpected answer"));
      }
    });
    child.once("error", (e) => finish(new Error(`Could not start the setup page: ${e?.message ?? e}`)));
    child.once("exit", (code) => finish(new Error(`The setup page exited before it started (exit ${code ?? "signal"})`)));
  });
}

/** Hold `setup-ui.json.lock` while `fn` runs, so two launches can't both start a server. */
async function withLaunchLock(fn, deps = {}) {
  const lock = `${deps.recordFile ?? setupUiPath()}.lock`;
  mkdirSync(path.dirname(lock), { recursive: true });
  const deadline = Date.now() + (deps.lockWaitMs ?? LAUNCH_LOCK_WAIT_MS);
  for (;;) {
    try {
      const fd = openSync(lock, "wx");
      writeSync(fd, String(process.pid));
      closeSync(fd);
      break;
    } catch (e) {
      if (e?.code !== "EEXIST" && e?.code !== "EPERM" && e?.code !== "EBUSY") throw e;
    }
    try {
      // A launcher that died holding it: the lock is older than any launch takes.
      if (Date.now() - statSync(lock).mtimeMs > LAUNCH_LOCK_STALE_MS) unlinkSync(lock);
    } catch {
      /* released meanwhile */
    }
    if (Date.now() > deadline) throw new Error("Another setup ui is starting; try again");
    await new Promise((r) => setTimeout(r, 100));
  }
  try {
    return await fn();
  } finally {
    try {
      unlinkSync(lock);
    } catch {
      /* ignore */
    }
  }
}

/**
 * `setup ui`: stop any running setup page, start a new hidden one (`setup ui --run`) and return its
 * one-time link. The child makes the token and sends it back over its stdout pipe, so it is never in
 * argv or the environment. The browser is opened only with `open`.
 */
export async function launchSetupUi(options = {}, deps = {}) {
  const minutes = parseTimeoutMinutes(options.timeoutMin);
  if (options.header) validateHeaderName(options.header);
  return withLaunchLock(() => startServerProcess({ ...options, minutes }, deps), deps);
}

async function startServerProcess({ bot = null, header = null, minutes, open = false }, deps) {
  const previous = await stopSetupUi(deps);
  const args = [
    BIN_PATH,
    "setup",
    "ui",
    "--run",
    ...(bot ? ["--bot", bot] : []),
    ...(header ? ["--header", header] : []),
    "--timeout",
    String(minutes),
  ];
  const child = (deps.spawn ?? spawn)(process.execPath, args, {
    detached: true,
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
    // Not the caller's directory (often a bot's worktree): the server must not pin it.
    cwd: homedir(),
    env: { ...(deps.env ?? process.env), [envName("NO_WATCH")]: "1" },
  });
  let hello;
  try {
    hello = await readHandshake(child, deps.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS);
  } catch (e) {
    try {
      child.kill();
    } catch {
      /* gone */
    }
    throw e;
  } finally {
    child.stdout.destroy?.();
    child.unref?.();
  }
  const url = `http://127.0.0.1:${hello.port}/s/${hello.token}`;
  const opened = open ? openBrowser(url, deps.browser ?? {}) : { opened: false };
  return {
    ok: true,
    url,
    expiresAt: hello.expiresAt,
    pid: child.pid,
    ...(bot ? { bot } : {}),
    fallback: fallbackCommand(bot),
    ...opened,
    ...(previous.stopped ? { replaced: previous.pid } : {}),
  };
}

/**
 * `setup ui --run`: the hidden server itself. Writes setup-ui.json, sends `{ port, token, expiresAt }` as
 * one stdout line (its only output), then serves until it stops, and removes its record.
 */
export async function runSetupUiServer({ bot = null, header = null, timeoutMin } = {}, deps = {}) {
  const out = deps.stdout ?? process.stdout;
  // The launcher stops reading after the handshake; a later write must not crash the server.
  out.on?.("error", () => {});
  const timeoutMs = parseTimeoutMinutes(timeoutMin) * 60_000;
  const log = deps.log ?? makeLogger(deps.logFile ?? watcherLogPath());
  const actions = createSetupActions({ bot, header }, deps);
  const pid = deps.pid ?? process.pid;
  const server = createSetupServer({ bot, mode: "setup", actions, timeoutMs, pid, log }, deps);
  const info = await server.start();
  writeSetupUiRecord({ pid, port: info.port, mode: "setup", startedAt: info.startedAt, expiresAt: info.expiresAt }, deps);
  out.write(`${JSON.stringify({ port: info.port, token: info.token, expiresAt: info.linkExpiresAt })}\n`);
  const stop = () => server.close("stopped");
  const signals = deps.signals ?? process;
  signals.on?.("SIGTERM", stop);
  signals.on?.("SIGINT", stop);
  try {
    return await server.closed;
  } finally {
    signals.off?.("SIGTERM", stop);
    signals.off?.("SIGINT", stop);
    removeSetupUiRecord(pid, deps);
  }
}
