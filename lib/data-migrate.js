import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { dataDir, legacyDataDir } from "./paths.js";
import { secureSecretFile } from "./auth.js";
import { LEGACY_STOP_MARK_PREFIX, retireLegacyWatcher } from "./watcher.js";
import { envValue } from "./env.js";

/**
 * One-time move of this tool's state from the folder it used before the rename (~/.t3/bots) to its
 * data dir (~/.grokbot-dispatcher, or GROKBOT_DISPATCHER_HOME). Runs when the data dir is missing (or
 * empty) and the old folder has state files. The files are copied into a staging folder next to the
 * data dir, each one read back and compared, and the staging folder is then renamed into place, so
 * the data dir appears complete or not at all. The old files stay where they are; a short note there
 * says where they went. A watcher this checkout started from the old folder is stopped first, so the
 * copy is its final state; one from another checkout keeps running on the old files, untouched.
 * A pid file is not copied (it stands for a process serving the old folder): what it had seen goes to
 * the new folder's watch.last.json, so the new watcher catches up from there.
 */

/** Left in the old folder after a migration. */
export const MOVED_NOTE = "MOVED-TO-GROKBOT-DISPATCHER.txt";
/** The only subfolder copied: the old folder may also hold a checkout of this tool, which stays put. */
const STATE_SUBDIRS = new Set(["watch-dry-run"]);
/** Lock and temp files belong to the process that made them. */
const TRANSIENT_RE = /\.(lock|tmp|break)$/i;
const PID_FILE = "watch.pid.json";
const LAST_FILE = "watch.last.json";
/** Secrets get a user-only ACL again: a copy inherits its new folder's. */
const SECRET_RE = /(\.token|^notify\.json)$/i;
const STAGING_MARK = ".migrating-";
/** A staging folder this old was left by a migration that died; a newer one may still be in use. */
const STALE_STAGING_MS = 10 * 60_000;
const RENAME_TRIES = 5;
const RENAME_RETRY_MS = 100;

function samePath(a, b) {
  const norm = (p) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));
  return norm(a) === norm(b);
}

function isDir(p) {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** True for a folder with nothing in it; false when it has entries or is missing. */
function isEmptyDir(p) {
  try {
    return readdirSync(p).length === 0;
  } catch {
    return false;
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isStateFile(name) {
  return !TRANSIENT_RE.test(name) && name !== MOVED_NOTE && name !== PID_FILE && !name.startsWith(LEGACY_STOP_MARK_PREFIX);
}

/**
 * The old folder's state files to copy, relative to it: its files and those of the watcher's dry-run
 * folder, without locks, temp files, the note, pid files or stop marks.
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
  try {
    bytes = readFileSync(src);
  } catch (e) {
    if (e?.code === "ENOENT") return false;
    throw e;
  }
  const { atime, mtime } = statSync(src);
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
      sleepSync(RENAME_RETRY_MS);
    }
  }
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** When a watcher record last heard from T3 (ms), or -Infinity. */
function seenMs(info) {
  const times = [info?.lastEventAt, info?.lastPollAt].map((v) => Date.parse(v ?? "")).filter(Number.isFinite);
  return times.length ? Math.max(...times) : -Infinity;
}

/**
 * For each watcher folder (main, dry run) with a pid file in the old folder: keep what that watcher
 * had seen as the copy's watch.last.json, unless the copied watch.last.json is more recent.
 */
function carryLastWatcher(from, staging, nowIso) {
  for (const rel of ["", ...STATE_SUBDIRS]) {
    const info = readJson(path.join(from, rel, PID_FILE));
    if (!Number.isInteger(info?.pid)) continue;
    const lastFile = path.join(staging, rel, LAST_FILE);
    if (seenMs(readJson(lastFile)) >= seenMs(info)) continue;
    const { pid, startedAt, heartbeatAt, lastEventAt, lastPollAt } = info;
    mkdirSync(path.dirname(lastFile), { recursive: true, mode: 0o700 });
    writeFileSync(lastFile, `${JSON.stringify({ pid, startedAt, heartbeatAt, lastEventAt, lastPollAt, stoppedAt: nowIso })}
`, { mode: 0o600 });
  }
}

export function movedNoteText(to, nowIso) {
  return [
    `grokbot-dispatcher (formerly t3bot) keeps its data in ${to} now.`,
    `The files in this folder were copied there on ${nowIso} and are no longer used by it.`,
    "They were left here so nothing is lost and an older version that is still running keeps working.",
    "Once no older version runs from here, the copied files can be deleted (not any checkout of the tool kept in this folder).",
    "",
  ].join("\n");
}

/**
 * Migrate the old folder's state into the data dir if the data dir is missing or empty. Never touches
 * the old files apart from adding the note. Throws (and leaves no data dir) when a copy fails or a
 * secret can't be restricted to the user, and when a watcher this checkout started from the old folder
 * is still running and can't be stopped first (or may not be: an isolated GROKBOT_DISPATCHER_WATCH_DIR
 * is a test setup, which never stops the real watcher).
 * @param {object} [deps] `from`, `to` (folders), `now()`, `secureSecretFile`, `retireLegacyWatcher`,
 *   `mayStopWatcher` for tests
 * @returns {{ migrated: boolean, reason?: string, from?: string, to?: string, files?: string[] }}
 */
export function migrateLegacyData(deps = {}) {
  const from = deps.from ?? legacyDataDir();
  const to = deps.to ?? dataDir();
  const now = deps.now ?? (() => new Date());
  const secure = deps.secureSecretFile ?? secureSecretFile;
  const retire = deps.retireLegacyWatcher ?? retireLegacyWatcher;
  const mayStop = deps.mayStopWatcher ?? !envValue("WATCH_DIR");
  if (samePath(from, to)) return { migrated: false, reason: "same-dir" };
  if (existsSync(to) && !isEmptyDir(to)) return { migrated: false, reason: "exists" };
  if (!isDir(from)) return { migrated: false, reason: "no-legacy-data" };
  const hasPid = [PID_FILE, path.join("watch-dry-run", PID_FILE)].some((rel) => existsSync(path.join(from, rel)));
  if (!legacyStateFiles(from).length && !hasPid) return { migrated: false, reason: "no-legacy-data" };

  removeStaleStaging(to, now().getTime());
  mkdirSync(path.dirname(to), { recursive: true });
  const staging = `${to}${STAGING_MARK}${process.pid}-${randomBytes(4).toString("hex")}`;
  const copied = [];
  try {
    mkdirSync(staging, { mode: 0o700 });
    // Before copying: the copy is then that watcher's last state, not one it changes afterwards.
    const stop = retire({ legacyPidFile: path.join(from, PID_FILE), mayStop, recordLast: false });
    if (stop.reason === "would-stop") {
      throw new Error(`the watcher running from ${from} (pid ${stop.pid}) must stop first; run a command without GROKBOT_DISPATCHER_WATCH_DIR once`);
    }
    if (stop.reason === "could-not-stop" || stop.reason?.startsWith("error:")) {
      throw new Error(`the watcher running from ${from}${stop.pid ? ` (pid ${stop.pid})` : ""} could not be stopped (${stop.error ?? stop.reason}); stop it and run the command again`);
    }
    for (const rel of legacyStateFiles(from)) {
      const dest = path.join(staging, rel);
      mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
      if (!copyVerified(path.join(from, rel), dest)) continue;
      if (SECRET_RE.test(path.basename(rel)) && secure(dest, deps) === false) {
        throw new Error(`could not restrict ${dest} to the current user`);
      }
      copied.push(rel);
    }
    carryLastWatcher(from, staging, now().toISOString());
    renameIntoPlace(staging, to);
  } catch (e) {
    rmSync(staging, { recursive: true, force: true });
    if (existsSync(to) && !isEmptyDir(to)) return { migrated: false, reason: "exists" };
    throw new Error(`Could not copy this tool's data from ${from} to ${to}: ${e?.message ?? e}. The files in ${from} were left as they were; fix the cause and run the command again.`);
  }
  try {
    writeFileSync(path.join(from, MOVED_NOTE), movedNoteText(to, now().toISOString()), "utf8");
  } catch {
    /* only a hint */
  }
  return { migrated: true, from, to, files: copied };
}
