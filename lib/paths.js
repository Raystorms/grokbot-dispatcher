import { homedir } from "node:os";
import path from "node:path";
import { envName, envValue } from "./env.js";
import { DEFAULT_BACKEND } from "./backend/default.js";

/** Expand leading ~ on Unix and Windows (%USERPROFILE% / homedir). */
export function expandHome(input) {
  if (!input || typeof input !== "string") return input;
  if (input === "~") return homedir();
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return path.join(homedir(), input.slice(2));
  }
  return input;
}

/** T3 Code's own folder (~/.t3): its userdata and provider caches, only read. */
export function t3BaseDir() {
  return path.join(homedir(), ".t3");
}

/** Env var that moves this tool's own state folder (default ~/.grokbot-dispatcher). */
export const DATA_DIR_ENV = envName("HOME");

/**
 * This tool's own state: the shared T3 API key, the thread store, sent logs, read positions, worktree claims and
 * options, notify config, takeover and the watcher's files. GROKBOT_DISPATCHER_HOME moves it (a
 * relative path is taken from the home folder).
 */
export function dataDir(env = process.env) {
  const override = env[DATA_DIR_ENV];
  // A relative one is taken from the home folder, so every command (whatever its folder) and the watcher agree.
  return override ? path.resolve(homedir(), expandHome(override)) : path.join(homedir(), ".grokbot-dispatcher");
}

export function t3UserdataDir() {
  return path.join(t3BaseDir(), "userdata");
}

/** The one T3 API key every bot uses (bots are told apart by --bot, their agent ID, not by the key). */
export function sharedTokenPath() {
  return path.join(dataDir(), "t3-shared.token");
}

/** What the shared key's renewal last did (times, session ids, errors; never the key), next to the key file. */
export function sharedTokenRenewPath(tokenPath = sharedTokenPath()) {
  return path.join(path.dirname(tokenPath), "t3-shared.renew.json");
}

/**
 * Where `--attach <https:// URL>` keeps a file while it is sent (lib/attachment-download.js): one folder per download,
 * removed as soon as the message is out (anything left by a killed command is swept an hour later).
 */
export function attachmentTempDir() {
  return path.join(dataDir(), "tmp", "attachments");
}

/**
 * The handoff prompts `send` writes when it refuses a cold, large thread (lib/context-guard.js): one file per thread,
 * `<thread id>.md`, for `next --prompt-file`; the next refusal of the same thread replaces it.
 */
export function handoffDir() {
  return path.join(dataDir(), "handoffs");
}

/** `--key` records of `send` and `launch` (lib/state/command-keys.js), every bot's, kept a week. */
export function commandKeysPath() {
  return path.join(dataDir(), "command-keys.json");
}

/**
 * A bot's own files are named after its agent ID (lib/state/bots.js): `<id>.sent.json`, `<id>.read.json`,
 * `<id>.worktrees.json`, `<id>.worktree-claims.json`. BOT_FILE_KINDS lists the suffixes. Its threads are in the
 * thread store (threadStorePaths), with every other bot's.
 */
export const BOT_FILE_KINDS = ["sent", "read", "worktrees", "worktree-claims"];

/**
 * The thread store (lib/state/thread-store.js): every thread and CLI session the bots started, one record each,
 * in `threads.active.json` (what the watcher looks after) and `threads.settled.json` (done, kept for reuse), both
 * changed under one lock (`threads.store.lock`).
 */
export function threadStorePaths(dir = dataDir()) {
  return {
    active: path.join(dir, "threads.active.json"),
    settled: path.join(dir, "threads.settled.json"),
    lock: path.join(dir, "threads.store"),
  };
}

export function botWorktreeClaimsPath(botId) {
  return path.join(dataDir(), `${botId}.worktree-claims.json`);
}

/** Per-thread read positions for `read` (bot-local, this machine only). */
export function botReadStatePath(botId) {
  return path.join(dataDir(), `${botId}.read.json`);
}

/** Ids of the messages a bot sent and the requests it answered (to tell bot from user in `read`). */
export function botSentLogPath(botId) {
  return path.join(dataDir(), `${botId}.sent.json`);
}

/**
 * The CLI sessions the bots started on a CLI backend (lib/state/session-registry.js), one file for every bot and
 * backend: a hook event names only its session, and the registry says whose it is.
 */
export function sessionRegistryPath() {
  return path.join(dataDir(), "cli-sessions.json");
}

/** A backend name as it may appear in a path: lower-case letters, digits and `-` (as lib/backend/index.js names them). */
const BACKEND_NAME_RE = /^[a-z][a-z0-9-]{0,39}$/;

/**
 * The folder a CLI backend's hooks drop their event files in (lib/sessions/hook-events.js), one per backend. Throws
 * for a name that isn't a backend name, so no other text ever becomes part of the path.
 */
export function hookInboxDir(backend) {
  if (typeof backend !== "string" || !BACKEND_NAME_RE.test(backend)) throw new Error("A hook inbox needs a backend name (lower-case letters, digits and -)");
  return path.join(dataDir(), "hook-events", backend);
}

/**
 * The file a CLI backend locks (`<file>.lock`, lib/json-store.js withFileLockAsync) while it sends a prompt into one
 * session, so two sends into it go one after the other (codex: also while it archives or unarchives the session's
 * thread, lib/backend/codex/writer.js withArchiveLock). Only the session's thread id is used, with anything but
 * letters, digits, `.`, `_` and `-` replaced.
 */
export function sessionSendLockFile(threadId) {
  const safe = String(threadId ?? "").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 200);
  if (!safe || /^\.+$/.test(safe)) throw new Error("A session send lock needs the session's thread id");
  return path.join(dataDir(), "session-sends", safe);
}

/** Per-worktree options that must survive reuse (e.g. skip LFS). */
export function botWorktreeOptionsPath(botId) {
  return path.join(dataDir(), `${botId}.worktrees.json`);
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

/** Each bot's display name, by agent ID (lib/state/bots.js); not secret. */
export function botsFilePath() {
  return path.join(dataDir(), "bots.json");
}

/** Where `bot migrate` keeps a copy of every file it changed, one folder per run. */
export function migrateBackupDir() {
  return path.join(dataDir(), "migrate-backup");
}

export function notifyConfigPath() {
  return path.join(botsDir(), "notify.json");
}

/**
 * Watcher runtime files (pid, lock, state, log). GROKBOT_DISPATCHER_WATCH_DIR runs a separate watcher
 * that cannot clash.
 */
export function watchDir() {
  const dir = envValue("WATCH_DIR");
  return dir ? path.resolve(expandHome(dir)) : botsDir();
}

export function dryRunWatchDir() {
  return path.join(botsDir(), "watch-dry-run");
}

/**
 * The watcher's state for one backend's threads: `notify-state.json` for the default backend (the file it
 * always had), `notify-state.<backend>.json` for any other.
 */
export function notifyStatePath(backend = DEFAULT_BACKEND) {
  const name = String(backend ?? "").trim().toLowerCase() || DEFAULT_BACKEND;
  return path.join(watchDir(), name === DEFAULT_BACKEND ? "notify-state.json" : `notify-state.${name}.json`);
}

/** A registered thread's explicit progress delivery receipt, keyed by its hashed id. */
export function threadUpdatePath(threadKey) {
  return path.join(dataDir(), "thread-updates", `${threadKey}.json`);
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

/** What a watcher restarting for the tray's Update leaves its successor (lib/watcher/self-update.js): read once. */
export function watcherUpdatePath() {
  return path.join(watchDir(), "watch.update.json");
}

export function watcherLogPath() {
  return path.join(watchDir(), "watch.log");
}

/** The local setup page's record (`setup ui`): pid, port, mode, start and end. Never its link or token. */
export function setupUiPath() {
  return path.join(dataDir(), "setup-ui.json");
}

/** The merges `merge-when-green` queued for the watcher (lib/repo/merge-store.js). */
export function pendingMergesPath() {
  return path.join(dataDir(), "pending-merges.json");
}

/** Launches held for low usage until a relevant window resets (lib/state/held-launch-store.js). */
export function heldLaunchesPath() {
  return path.join(dataDir(), "held-launches.json");
}

/** The device's compute queue (lib/state/compute-store.js): jobs waiting and running, and how long past ones took. */
export function computeQueuePath() {
  return path.join(dataDir(), "compute-queue.json");
}

/** The last reading of the machine the queue's waiting jobs share (lib/compute/machine.js). */
export function computeMachinePath() {
  return path.join(dataDir(), "compute-machine.json");
}

/** The checks `verify` passed, by the code they ran on (lib/state/verify-store.js). */
export function verifyResultsPath() {
  return path.join(dataDir(), "verify-results.json");
}

/** Where `verify` keeps the output of its checks, a file per run, for two days (lib/repo/verify-log.js). */
export function verifyLogsDir() {
  return path.join(dataDir(), "verify-logs");
}

/** Non-secret user settings (e.g. `{"tray": false}`), kept apart from notify.json. */
export function settingsPath() {
  return path.join(dataDir(), "settings.json");
}

/**
 * The harness hooks' own folder (lib/harness/): `sessions/` (what each session was already shown), `grants/` (a guard's
 * one-time allowances) and `events.log`.
 */
export function harnessDir() {
  return path.join(dataDir(), "harness");
}

/** The fleet's own rules and guards on this device (lib/harness/rules-file.js), written by whoever leads it. */
export function fleetRulesPath() {
  return path.join(dataDir(), "harness-rules.json");
}

/** The overlapping edits bots were told of (lib/state/overlap-store.js). */
export function overlapsToldPath() {
  return path.join(dataDir(), "overlaps-told.json");
}

/** The checkouts workers (subagents, delegated tasks) got through `worktree --worker` (lib/state/worker-checkouts.js). */
export function workerCheckoutsPath(dir = dataDir()) {
  return path.join(dir, "worker-checkouts.json");
}
