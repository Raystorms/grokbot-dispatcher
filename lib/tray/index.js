import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { redactSecrets } from "../output.js";
import { envValue } from "../env.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.join(HERE, "..", "..", "bin", "grokbot-dispatcher.mjs");

/** Respawns after the helper's first start, for the watcher's whole life; then it runs without a tray. */
export const TRAY_MAX_RETRIES = 3;
/** Delay before respawn n (1-based): 2 s, 4 s, 8 s. */
export const trayRetryDelayMs = (n) => 1000 * 2 ** n;
const LINE_MAX = 8192;
const STDERR_TAIL = 2000;

/** `GROKBOT_DISPATCHER_TRAY` values that turn the tray off. */
const OFF_VALUES = new Set(["0", "false", "off", "no"]);

export function packageVersion() {
  try {
    return JSON.parse(readFileSync(path.join(HERE, "..", "..", "package.json"), "utf8")).version ?? "";
  } catch {
    return "";
  }
}

/** Why the watcher runs without a tray (null: it gets one), before looking for the helper. */
export function traySkipReason({ dryRun = false, env = process.env, platform = process.platform, settings = {} } = {}) {
  if (dryRun) return "dry-run";
  if (envValue("WATCH_DIR", env)) return "watch-dir";
  if (OFF_VALUES.has(String(envValue("TRAY", env) ?? "").trim().toLowerCase())) return "opted-out";
  if (settings?.tray === false) return "opted-out";
  if (platform !== "win32" && platform !== "darwin") return "unsupported-platform";
  return null;
}

/** How to start this platform's helper: `{ command, args, file }`, or `{ skip }` when there is none. */
export function helperSpec(platform = process.platform, { dir = HERE, exists = existsSync } = {}) {
  let spec;
  if (platform === "win32") {
    const file = path.join(dir, "tray-win.ps1");
    spec = { command: "powershell", args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", file], file };
  } else if (platform === "darwin") {
    const file = path.join(dir, "tray-mac.jxa");
    spec = { command: "osascript", args: ["-l", "JavaScript", file], file };
  } else {
    return { skip: "unsupported-platform" };
  }
  return exists(spec.file) ? spec : { skip: "no-helper" };
}

const SIGNALS = ["SIGTERM", "SIGINT"];

/**
 * Runs `fn` when the process exits, also on SIGTERM/SIGINT (which end Node without an `exit` event):
 * there it runs `fn`, then raises the signal again with the default handling. Returns the remover.
 */
export function killOnProcessExit(fn) {
  const onSignal = (sig) => {
    remove();
    fn();
    process.kill(process.pid, sig);
  };
  const remove = () => {
    process.off("exit", fn);
    for (const s of SIGNALS) process.off(s, onSignal);
  };
  process.on("exit", fn);
  for (const s of SIGNALS) process.on(s, onSignal);
  return remove;
}

/** Starts `setup ui --open` in its own detached process. */
export function openSetup({ spawnImpl = spawn, execPath = process.execPath, binPath = BIN_PATH } = {}) {
  const child = spawnImpl(execPath, [binPath, "setup", "ui", "--open"], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    cwd: homedir(),
  });
  child.on?.("error", () => {});
  child.unref?.();
  return child;
}

/**
 * The tray supervisor, run by the watcher once it owns the pid file. Starts the platform's helper
 * (a tray icon) with the data dir, the watcher's pid and the version, reads its action lines
 * (`ready`, `action:open-setup`, `action:stop`, `error:<text>`), respawns it after a crash (at most
 * TRAY_MAX_RETRIES times, then `tray-failed` once) and kills it when the watcher goes away.
 * Helper contract: it must also exit by itself once the watcher pid it was given is gone (a watcher
 * killed on Windows runs no exit handler).
 * `onChange(status)` is called when the tray's `{ running, pid, reason }` changes.
 */
export function startTray(opts = {}) {
  const {
    dryRun = false,
    env = process.env,
    platform = process.platform,
    settings = {},
    dataDir,
    watcherPid = process.pid,
    version = packageVersion(),
    log = () => {},
    onChange = () => {},
    stopWatcher = () => {},
    spawnImpl = spawn,
    spawnSetup = () => openSetup(),
    later = (ms, fn) => setTimeout(fn, ms),
    cancel = (t) => clearTimeout(t),
    onProcessExit = killOnProcessExit,
  } = opts;

  let state = { running: false, pid: null, reason: null };
  const set = (next, notify = true) => {
    state = next;
    if (notify) onChange({ ...state });
  };
  const idle = (reason) => ({ status: () => ({ running: false, pid: null, reason }), stop: () => {} });

  const skip = traySkipReason({ dryRun, env, platform, settings });
  if (skip) return idle(skip);
  const spec = opts.helper ?? helperSpec(platform, { exists: opts.exists });
  if (spec.skip) return idle(spec.skip);

  let child = null;
  let retries = 0;
  let retryTimer = null;
  let stopped = false;
  const removers = [];

  const kill = (leave = false) => {
    if (retryTimer) cancel(retryTimer);
    retryTimer = null;
    const c = child;
    child = null;
    if (c && !leave && c.exitCode == null && c.signalCode == null) {
      try {
        c.kill();
      } catch {
        /* already gone */
      }
    }
  };

  const stop = ({ leave = false } = {}) => {
    if (stopped) return;
    stopped = true;
    kill(leave);
    for (const remove of removers.splice(0)) remove();
    state = { running: false, pid: null, reason: "stopped" };
  };

  const onLine = (raw) => {
    const line = raw.trim();
    if (!line) return;
    if (line === "ready") {
      log("tray-ready", { trayPid: child?.pid ?? null });
    } else if (line === "action:open-setup") {
      log("tray-open-setup");
      try {
        spawnSetup();
      } catch (e) {
        log("tray-open-setup-failed", { error: e?.message ?? String(e) });
      }
    } else if (line === "action:stop") {
      log("tray-stop");
      // Same path as `watch --stop`; the helper goes first so the stop isn't taken for a crash.
      stop();
      stopWatcher();
    } else if (line.startsWith("error:")) {
      log("tray-error", { error: redactSecrets(line.slice("error:".length).trim()) });
    } else {
      log("tray-unknown-line", { error: redactSecrets(line.slice(0, 200)) });
    }
  };

  const launch = () => {
    retryTimer = null;
    if (stopped) return;
    let c;
    try {
      c = spawnImpl(spec.command, [...spec.args, dataDir ?? "", String(watcherPid), String(version)], {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        cwd: homedir(),
      });
    } catch (e) {
      gone(null, { error: e?.message ?? String(e) });
      return;
    }
    child = c;
    let buf = "";
    let errTail = "";
    c.stdout?.setEncoding?.("utf8");
    c.stdout?.on("data", (chunk) => {
      buf += chunk;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop();
      if (buf.length > LINE_MAX) buf = "";
      for (const line of lines) if (c === child) onLine(line);
    });
    c.stderr?.setEncoding?.("utf8");
    c.stderr?.on("data", (chunk) => {
      errTail = (errTail + chunk).slice(-STDERR_TAIL);
    });
    let done = false;
    const end = (fields) => {
      if (done) return;
      done = true;
      if (c !== child) return; // killed on purpose, or replaced
      child = null;
      gone(c, { ...fields, ...(errTail.trim() ? { stderr: redactSecrets(errTail.trim()) } : {}) });
    };
    c.on("error", (e) => end({ error: e?.message ?? String(e) }));
    c.on("exit", (code, signal) => end({ code, signal }));
    if (c.pid) set({ running: true, pid: c.pid, reason: null });
  };

  function gone(c, fields) {
    if (stopped) return;
    const { stderr, ...rest } = fields;
    log("tray-exit", { trayPid: c?.pid ?? null, ...rest, ...(stderr ? { error: stderr } : {}) });
    if (retries >= TRAY_MAX_RETRIES) {
      log("tray-failed", { tries: retries + 1 });
      set({ running: false, pid: null, reason: "failed" });
      return;
    }
    retries += 1;
    set({ running: false, pid: null, reason: "restarting" });
    retryTimer = later(trayRetryDelayMs(retries), launch);
  }

  // Windows: a killed helper can't remove its icon (TerminateProcess runs no cleanup, so a ghost icon
  // stays until hovered), and it removes it and exits by itself within about a second of the
  // watcher's exit. So on Windows the watcher's exit leaves it be.
  removers.push(onProcessExit(() => stop({ leave: platform === "win32" })));
  launch();
  return { status: () => ({ ...state }), stop: () => stop() };
}
