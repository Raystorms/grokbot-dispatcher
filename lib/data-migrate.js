import { existsSync, mkdirSync, opendirSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { DRY_RUN_DIR, WATCH_LAST_FILE, WATCH_PID_FILE, dataDir, legacyDataDir } from "./paths.js";
import { secureSecretFile } from "./auth.js";
import { HEARTBEAT_MS, legacyWatcherFolders, normPath, readPidFile, recordLastWatcher, retireLegacyWatcher, retireLegacyWatchers, waitForExit, watcherLiveness } from "./watcher.js";
import { sleepMs } from "./json-store.js";
import { envSource, envValue } from "./env.js";

/**
 * One-time move of this tool's state from the folder it used before the rename (~/.t3/bots) to its
 * data dir (~/.grokbot-dispatcher, or GROKBOT_DISPATCHER_HOME). Runs when the data dir is missing (or
 * empty), the old folder has state files and was not copied before (see migrateLegacyData). The files are copied into a staging folder next to the
 * data dir, each one read back and compared, and the staging folder is then renamed into place, so
 * the data dir appears complete or not at all. The old files stay where they are; a short note there
 * says where they went (and records where they were copied, so it happens once). The watchers
 * running from the old folder (main and dry run) are stopped, so the copy is their final state.
 * A pid file is not copied (it stands for a process serving the old folder): what it had seen goes to
 * the new folder's watch.last.json, so the new watcher catches up from there.
 */

/** Left in the old folder after a migration. */
export const MOVED_NOTE = "MOVED-TO-GROKBOT-DISPATCHER.txt";
/** The only subfolder copied: the old folder may also hold a checkout of this tool, which stays put. */
const STATE_SUBDIRS = new Set([DRY_RUN_DIR]);
/** Lock and temp files belong to the process that made them. */
const TRANSIENT_RE = /\.(lock|tmp|break)$/i;
/** Secrets get a user-only ACL again: a copy inherits its new folder's. */
const SECRET_RE = /(\.token|^notify\.json)$/i;
const STAGING_MARK = ".migrating-";
/** A staging folder this old was left by a migration that died; a newer one may still be in use. */
const STALE_STAGING_MS = 10 * 60_000;
/** Up to 2 s: a scanner may hold a handle in the staging folder for a moment. */
const RENAME_TRIES = 20;
/** A stopped old watcher exits at its next heartbeat. */
const LEGACY_EXIT_WAIT_MS = HEARTBEAT_MS + 2000;
const RENAME_RETRY_MS = 100;

function isDir(p) {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** True for a folder with nothing in it; false when it has entries or is missing. Reads one entry at most. */
function isEmptyDir(p) {
  let dir = null;
  try {
    dir = opendirSync(p);
    return dir.readSync() === null;
  } catch {
    return false;
  } finally {
    dir?.closeSync();
  }
}

function isStateFile(name) {
  return !TRANSIENT_RE.test(name) && name !== MOVED_NOTE && name !== WATCH_PID_FILE;
}

/**
 * The old folder's state files to copy, relative to it: its files and those of the watcher's dry-run
 * folder, without locks, temp files, the note or pid files.
 */
export function legacyStateFiles(from) {
  const out = [];
  const walk = (dir, rel, top) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.isFile()) {
        if (isStateFile(ent.name)) out.push(path.join(rel, ent.name));
      } else if (top && ent.isDirectory() && STATE_SUBDIRS.has(ent.name)) {
        walk(path.join(dir, ent.name), path.join(rel, ent.name), false);
      }
    }
  };
  walk(from, "", true);
  return out.sort();
}

/** Copy one file and read the copy back; false when the source went away meanwhile (a rotated log). */
function copyVerified(src, dest) {
  let bytes;
  let times;
  try {
    // Times first: content written after them gets an older time, never newer content an old one.
    times = statSync(src);
    bytes = readFileSync(src);
  } catch (e) {
    if (e?.code === "ENOENT") return false;
    throw e;
  }
  const { atime, mtime } = times;
  writeFileSync(dest, bytes, { flag: "wx", mode: 0o600 });
  if (!readFileSync(dest).equals(bytes)) throw new Error(`the copy of ${src} does not match it`);
  // The watcher reads a corrupt state file's write time as its cutoff: keep the times.
  utimesSync(dest, atime, mtime);
  return true;
}

function removeStaleStaging(to, nowMs) {
  const parent = path.dirname(to);
  const prefix = `${path.basename(to)}${STAGING_MARK}`;
  let names = [];
  try {
    names = readdirSync(parent).filter((n) => n.startsWith(prefix));
  } catch {
    return;
  }
  for (const name of names) {
    const dir = path.join(parent, name);
    try {
      if (nowMs - statSync(dir).mtimeMs > STALE_STAGING_MS) rmSync(dir, { recursive: true, force: true });
    } catch {
      /* another process cleans it up */
    }
  }
}

function renameIntoPlace(staging, to) {
  for (let i = 1; ; i++) {
    try {
      // An empty data dir counts as missing; Windows can't rename over a folder, even an empty one.
      if (isEmptyDir(to)) rmdirSync(to);
      renameSync(staging, to);
      return;
    } catch (e) {
      // Another process got there first, or a scanner holds a handle in the staging folder for a moment.
      if (i >= RENAME_TRIES || (existsSync(to) && !isEmptyDir(to))) throw e;
      sleepMs(RENAME_RETRY_MS);
    }
  }
}

/**
 * For each watcher folder (main, dry run) with a pid record in the old folder: keep what that
 * watcher had seen as the copy's watch.last.json, unless the copied watch.last.json is more recent.
 */
function carryLastWatcher(staging, watchers) {
  for (const { rel, info } of watchers) {
    if (Number.isInteger(info?.pid)) recordLastWatcher(info, { lastFile: path.join(staging, rel, WATCH_LAST_FILE), keepNewer: true });
  }
}

/**
 * Stop the old folder's watchers (any checkout's; see retireLegacyWatcher). Throws when one may not
 * be stopped (an isolated watch dir is a test setup, which never stops the real watcher).
 * @returns {object[]} the results for the watchers it stopped (`rel`, `pid`, `info`)
 */
function stopLegacyWatchers(from, to, retireOne, mayStop) {
  const stops = retireLegacyWatchers({ from, to, retireOne, mayStop, recordLast: false });
  const blocked = stops.find((stop) => stop.reason === "would-stop");
  if (blocked) {
    throw new Error(`the watcher running from ${blocked.dir} (pid ${blocked.pid}) must stop first; run a command without ${envSource("WATCH_DIR")} once`);
  }
  return stops.filter((stop) => stop.retired);
}

/**
 * Copy the old folder's state files into a new staging folder next to `to`, each read back and
 * compared, secrets restricted to the user. Throws (removing the staging folder) when that fails.
 */
function stageCopy(from, to, secure, deps) {
  const staging = `${to}${STAGING_MARK}${process.pid}-${randomBytes(4).toString("hex")}`;
  const copied = [];
  try {
    mkdirSync(staging, { mode: 0o700 });
    for (const rel of legacyStateFiles(from)) {
      const dest = path.join(staging, rel);
      mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
      if (!copyVerified(path.join(from, rel), dest)) continue;
      if (SECRET_RE.test(path.basename(rel)) && secure(dest, deps) === false) {
        throw new Error(`could not restrict ${dest} to the current user`);
      }
      copied.push(rel);
    }
    return { staging, copied };
  } catch (e) {
    rmSync(staging, { recursive: true, force: true });
    throw e;
  }
}

/** Starts each line of the note naming a data dir the old files were copied to. */
const NOTE_TARGET = "Copied to: ";

/** The data dirs the old files were copied to (from the note); null when they were never copied. */
function copiedTo(from) {
  let text;
  try {
    text = readFileSync(path.join(from, MOVED_NOTE), "utf8");
  } catch {
    return null;
  }
  return text
    .split(/\r?\n/)
    .filter((l) => l.startsWith(NOTE_TARGET))
    .map((l) => l.slice(NOTE_TARGET.length).trim());
}

export function movedNoteText(to, nowIso, targets = [to]) {
  return [
    `grokbot-dispatcher (formerly t3bot) keeps its data in ${to} now.`,
    `The files in this folder were copied there on ${nowIso} and are no longer used by it.`,
    "They were left here so nothing is lost and an older version that is still running keeps working.",
    "Once no older version runs from here, the copied files can be deleted (not any checkout of the tool kept in this folder).",
    "",
    ...targets.map((t) => `${NOTE_TARGET}${t}`),
    "",
  ].join("\n");
}

/**
 * Migrate the old folder's state into the data dir if the data dir is missing or empty. Never touches
 * the old files apart from adding the note. The files are copied once; only the default data dir gets
 * a copy of its own when an earlier one went to another GROKBOT_DISPATCHER_HOME. A watcher running
 * from the old folder is stopped only after a full copy has worked (so a copy or permission problem
 * fails while it still runs); once it has exited (or another command stopped it), the files are
 * copied again, as it left them (if that fails, the first copy is used: complete, without its last
 * writes). Throws (and leaves no data dir) when the first copy fails or a secret can't be
 * restricted to the user, and when such a watcher may not be stopped (an isolated
 * GROKBOT_DISPATCHER_WATCH_DIR is a test setup, which never stops the real watcher).
 * @param {object} [deps] `from`, `to` (folders), `now()`, `secureSecretFile`, `retireLegacyWatcher`,
 *   `mayStopWatcher`, `defaultTo`, `kill`, `exitWaitMs` for tests
 * @returns {{ migrated: boolean, reason?: string, from?: string, to?: string, files?: string[],
 *   stopped?: string[] }} stopped: the folders (rel, "" for the watcher) whose old watcher it stopped
 *   (the caller starts the new one)
 */
export function migrateLegacyData(deps = {}) {
  const from = deps.from ?? legacyDataDir();
  const to = deps.to ?? dataDir();
  const now = deps.now ?? (() => new Date());
  const secure = deps.secureSecretFile ?? secureSecretFile;
  const retire = deps.retireLegacyWatcher ?? retireLegacyWatcher;
  const mayStop = deps.mayStopWatcher ?? !envValue("WATCH_DIR");
  const defaultTo = deps.defaultTo ?? dataDir({});
  if (normPath(from) === normPath(to)) return { migrated: false, reason: "same-dir" };
  if (existsSync(to) && !isEmptyDir(to)) return { migrated: false, reason: "exists" };
  if (!isDir(from)) return { migrated: false, reason: "no-legacy-data" };
  // Copied before: a new, empty data dir (another GROKBOT_DISPATCHER_HOME, a reset) starts empty,
  // unless it is the default one and the copy went elsewhere (a one-off GROKBOT_DISPATCHER_HOME).
  const targets = copiedTo(from);
  if (targets && (normPath(to) !== normPath(defaultTo) || targets.some((t) => normPath(t) === normPath(to)))) {
    return { migrated: false, reason: "moved-before" };
  }
  // The old watchers' pid records as they are before anything is copied.
  const watchers = legacyWatcherFolders(from).map((f) => ({ ...f, info: readPidFile({ pidFile: f.pidFile }) }));
  if (!watchers.some((w) => w.info) && !legacyStateFiles(from).length) return { migrated: false, reason: "no-legacy-data" };

  removeStaleStaging(to, now().getTime());
  mkdirSync(path.dirname(to), { recursive: true });
  let staged = null;
  let stopped = [];
  try {
    const running = watchers.filter((w) => watcherLiveness(w.info, deps.nowMs ?? Date.now(), deps).running);
    // A full copy while the old watchers still run: if it fails, they keep running.
    staged = stageCopy(from, to, secure, deps);
    const stops = stopLegacyWatchers(from, to, retire, mayStop);
    stopped = stops.map((stop) => stop.rel);
    for (const stop of stops) {
      // Its record as it stopped: what it had seen last.
      const w = watchers.find((x) => x.rel === stop.rel);
      if (w && stop.info) w.info = stop.info;
    }
    if (running.length || stops.length) {
      // Stopped here or by another command: once they have exited, again, as they left the files. If
      // that copy fails, the first one is complete all the same.
      const deadline = Date.now() + (deps.exitWaitMs ?? LEGACY_EXIT_WAIT_MS);
      for (const w of [...running, ...stops]) waitForExit(w.info?.pid ?? w.pid, Math.max(0, deadline - Date.now()), deps);
      try {
        const again = stageCopy(from, to, secure, deps);
        rmSync(staged.staging, { recursive: true, force: true });
        staged = again;
      } catch {
        /* keep the first copy */
      }
    }
    carryLastWatcher(staged.staging, watchers);
    renameIntoPlace(staged.staging, to);
  } catch (e) {
    if (staged) rmSync(staged.staging, { recursive: true, force: true });
    if (existsSync(to) && !isEmptyDir(to)) return { migrated: false, reason: "exists", stopped };
    throw new Error(`Could not copy this tool's data from ${from} to ${to}: ${e?.message ?? e}. The files in ${from} were left as they were; fix the cause and run the command again.`);
  }
  try {
    writeFileSync(path.join(from, MOVED_NOTE), movedNoteText(to, now().toISOString(), [...(targets ?? []), to]), "utf8");
  } catch {
    /* only a hint */
  }
  return { migrated: true, from, to, files: staged.copied, stopped };
}
