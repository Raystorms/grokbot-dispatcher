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

/** Per-thread read positions for `read` (bot-local, this machine only). */
export function botReadStatePath(botName) {
  return path.join(t3BaseDir(), "bots", `${botName}.read.json`);
}

/** Ids of the messages a bot sent and the requests it answered (to tell bot from user in `read`). */
export function botSentLogPath(botName) {
  return path.join(t3BaseDir(), "bots", `${botName}.sent.json`);
}

/** Per-worktree options that must survive reuse (e.g. skip LFS). */
export function botWorktreeOptionsPath(botName) {
  return path.join(t3BaseDir(), "bots", `${botName}.worktrees.json`);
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

/** Threads the user stepped into: paused / taken over / handed back (written by the watcher and the CLI). */
export function takeoverStatePath() {
  return path.join(watchDir(), "takeover.json");
}

/** Threads a bot opted out of the watcher's default limit auto-resume (`auto-resume --off`; written by the CLI). */
export function autoResumeStatePath() {
  return path.join(watchDir(), "auto-resume.json");
}

export function watcherPidPath() {
  return path.join(watchDir(), "watch.pid.json");
}

export function watcherSpawnLockPath() {
  return path.join(watchDir(), "watch.spawn.lock");
}

/** What the last stopped watcher had seen (written by `watch --stop`): a restart catches up from there. */
export function watcherLastPath() {
  return path.join(watchDir(), "watch.last.json");
}

export function watcherLogPath() {
  return path.join(watchDir(), "watch.log");
}
