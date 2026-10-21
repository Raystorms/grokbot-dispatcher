import { homedir } from "node:os";
import path from "node:path";

/** Expand leading ~ on Unix and Windows (%USERPROFILE% / homedir). */
export function expandHome(input) {
  if (!input || typeof input !== "string") return input;
  if (input === "~") return homedir();
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return path.join(homedir(), input.slice(2));
  }
  return input;
}

export function t3BaseDir() {
  return path.join(homedir(), ".t3");
}

export function t3UserdataDir() {
  return path.join(t3BaseDir(), "userdata");
}

export function botTokenPath(botName) {
  return path.join(t3BaseDir(), "bots", `${botName}.token`);
}

export function botThreadLogPath(botName) {
  return path.join(t3BaseDir(), "bots", `${botName}.threads.json`);
}

export function botWorktreeClaimsPath(botName) {
  return path.join(t3BaseDir(), "bots", `${botName}.worktree-claims.json`);
}

export function providerCachePath(instanceId) {
  return path.join(t3BaseDir(), "caches", `${instanceId}.json`);
}

export function cachesDir() {
  return path.join(t3BaseDir(), "caches");
}

export function botsDir() {
  return path.join(t3BaseDir(), "bots");
}

export function notifyConfigPath() {
  return path.join(botsDir(), "notify.json");
}

/** Watcher runtime files (pid, lock, state, log). T3BOT_WATCH_DIR runs a separate watcher that cannot clash. */
export function watchDir() {
  return process.env.T3BOT_WATCH_DIR ? path.resolve(expandHome(process.env.T3BOT_WATCH_DIR)) : botsDir();
}

export function dryRunWatchDir() {
  return path.join(botsDir(), "watch-dry-run");
}

export function notifyStatePath() {
  return path.join(watchDir(), "notify-state.json");
}

export function watcherPidPath() {
  return path.join(watchDir(), "watch.pid.json");
}

export function watcherSpawnLockPath() {
  return path.join(watchDir(), "watch.spawn.lock");
}

export function watcherLogPath() {
  return path.join(watchDir(), "watch.log");
}
