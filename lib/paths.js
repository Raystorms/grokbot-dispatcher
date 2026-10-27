import { homedir } from "node:os";
import path from "node:path";
import { envName, envValue } from "./env.js";

/** Expand leading ~ on Unix and Windows (%USERPROFILE% / homedir). */
export function expandHome(input) {
  if (!input || typeof input !== "string") return input;
  if (input === "~") return homedir();
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return path.join(homedir(), input.slice(2));
  }
  return input;
}

/**
 * T3 Code's own folder (~/.t3): its userdata and provider caches, only read. (Its bots folder is this
 * tool's old data dir, where the migration adds a note and removes a running old watcher's pid
 * file; see lib/data-migrate.js.)
 */
export function t3BaseDir() {
  return path.join(homedir(), ".t3");
}

/** Env var that moves this tool's own state folder (default ~/.grokbot-dispatcher). */
export const DATA_DIR_ENV = envName("HOME");

/**
 * This tool's own state: bot tokens, thread logs, sent logs, read positions, worktree claims and
 * options, notify config, takeover and the watcher's files. GROKBOT_DISPATCHER_HOME moves it (a
 * relative path is taken from the home folder).
 */
export function dataDir(env = process.env) {
  const override = env[DATA_DIR_ENV];
  // A relative one is taken from the home folder, so every command (whatever its folder) and the watcher agree.
  return override ? path.resolve(homedir(), expandHome(override)) : path.join(homedir(), ".grokbot-dispatcher");
}

/** Where the state lived before the rename (~/.t3/bots); migrated once, see lib/data-migrate.js. */
export function legacyDataDir() {
  return path.join(t3BaseDir(), "bots");
}

export function t3UserdataDir() {
  return path.join(t3BaseDir(), "userdata");
}

export function botTokenPath(botName) {
  return path.join(dataDir(), `${botName}.token`);
}

export function botThreadLogPath(botName) {
  return path.join(dataDir(), `${botName}.threads.json`);
}

export function botWorktreeClaimsPath(botName) {
  return path.join(dataDir(), `${botName}.worktree-claims.json`);
}

/** Per-thread read positions for `read` (bot-local, this machine only). */
export function botReadStatePath(botName) {
  return path.join(dataDir(), `${botName}.read.json`);
}

/** Ids of the messages a bot sent and the requests it answered (to tell bot from user in `read`). */
export function botSentLogPath(botName) {
  return path.join(dataDir(), `${botName}.sent.json`);
}

/** Per-worktree options that must survive reuse (e.g. skip LFS). */
export function botWorktreeOptionsPath(botName) {
  return path.join(dataDir(), `${botName}.worktrees.json`);
}

export function providerCachePath(instanceId) {
  return path.join(t3BaseDir(), "caches", `${instanceId}.json`);
}

export function cachesDir() {
  return path.join(t3BaseDir(), "caches");
}

/** The per-bot files' folder: the data dir. */
export function botsDir() {
  return dataDir();
}

export function notifyConfigPath() {
  return path.join(botsDir(), "notify.json");
}

/**
 * Watcher runtime files (pid, lock, state, log). GROKBOT_DISPATCHER_WATCH_DIR (legacy T3BOT_WATCH_DIR)
 * runs a separate watcher that cannot clash.
 */
export function watchDir() {
  const dir = envValue("WATCH_DIR");
  // Like the data dir, a relative one is taken from the home folder (not each command's folder).
  return dir ? path.resolve(homedir(), expandHome(dir)) : botsDir();
}

/** The dry-run watcher's folder, inside the data dir (and inside ~/.t3/bots before the rename). */
export const DRY_RUN_DIR = "watch-dry-run";

export function dryRunWatchDir() {
  return path.join(botsDir(), DRY_RUN_DIR);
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

/** The watcher's file names, in its folder (and in ~/.t3/bots before the rename). */
export const WATCH_PID_FILE = "watch.pid.json";
export const WATCH_LAST_FILE = "watch.last.json";

export function watcherPidPath() {
  return path.join(watchDir(), WATCH_PID_FILE);
}

export function watcherSpawnLockPath() {
  return path.join(watchDir(), "watch.spawn.lock");
}

/** What the last stopped watcher had seen (written by `watch --stop`): a restart catches up from there. */
export function watcherLastPath() {
  return path.join(watchDir(), WATCH_LAST_FILE);
}

export function watcherLogPath() {
  return path.join(watchDir(), "watch.log");
}
