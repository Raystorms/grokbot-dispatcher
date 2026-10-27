import { existsSync, linkSync, lstatSync, mkdirSync, opendirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { homedir } from "node:os";
import { createHash, randomBytes } from "node:crypto";
import { DATA_DIR_ENV, DRY_RUN_DIR, WATCH_LAST_FILE, WATCH_PID_FILE, dataDir, legacyDataDir } from "./paths.js";
import { secureSecretFile } from "./auth.js";
import { HEARTBEAT_MS, isPidAlive, legacyWatcherFolders, normPath, readLastWatcher, readPidFile, recordLastWatcher, retireLegacyWatcher, retireLegacyWatchers, samePlace } from "./watcher.js";
import { sleepMs, withFileLock } from "./json-store.js";
import { envSource, envValue } from "./env.js";

/**
 * One-time move of this tool's state from the folder it used before the rename (~/.t3/bots) to its
 * data dir (~/.grokbot-dispatcher, or GROKBOT_DISPATCHER_HOME). Runs when the data dir is missing (or
 * empty), the old folder has state files and was not copied before. The files are copied into a staging folder next to the
 * data dir, each one read back and compared, and the staging folder is then renamed into place, so
 * the data dir appears complete or not at all. The old files stay where they are; a short note there
 * says where they went (and that they were copied: it happens once). The watchers
 * running from the old folder (main and dry run) are stopped, so the copy is their final state.
 * A pid file is not copied (it stands for a process serving the old folder): what it had seen goes to
 * the new folder's watch.last.json, so the new watcher catches up from there.
 */

/** Left in the old folder after a migration. */
export const MOVED_NOTE = "MOVED-TO-GROKBOT-DISPATCHER.txt";
/** Put in the data dir by a migration: where from, when, which files, and any secret left unrestricted. */
export const MIGRATION_RECORD = "migrated-from-t3bot.json";
/** The only subfolder copied: the old folder may also hold a checkout of this tool, which stays put. */
const STATE_SUBDIRS = new Set([DRY_RUN_DIR]);
/** Lock and temp files belong to the process that made them. */
const TRANSIENT_RE = /\.(lock|tmp|break)$/i;
/** Secrets get a user-only ACL again: a copy inherits its new folder's. */
const SECRET_RE = /(\.token|^notify\.json)$/i;
const STAGING_MARK = ".migrating-";
/** Up to 2 s: a scanner may hold a handle in the staging folder for a moment. */
const RENAME_TRIES = 20;
/** A stopped old watcher exits at its next heartbeat. */
const LEGACY_EXIT_WAIT_MS = HEARTBEAT_MS + 2000;
const RENAME_RETRY_MS = 100;

/** Files the OS puts in any folder it shows; an otherwise empty data dir with them counts as empty. */
const OS_METADATA = new Set([".DS_Store", "desktop.ini", "Thumbs.db"]);

/** "missing", "empty" or "full"; throws when the path can't be read as a folder (a file, no access). */
function dirState(p) {
  let dir = null;
  try {
    dir = opendirSync(p);
    // Folder metadata the OS adds (Finder, Explorer) doesn't make it full.
    for (let ent = dir.readSync(); ent; ent = dir.readSync()) if (!OS_METADATA.has(ent.name)) return "full";
    return "empty";
  } catch (e) {
    if (e?.code === "ENOENT") return "missing";
    throw e;
  } finally {
    dir?.closeSync();
  }
}

function isLink(p) {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

/** True for a folder with nothing in it; false when it has entries, is missing or can't be read. */
function isEmptyDir(p) {
  try {
    return dirState(p) === "empty";
  } catch {
    return false;
  }
}

/** Remove a staging folder; never throws (a later migration removes what is left). */
function removeStaging(dir) {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* left for removeLeftStaging */
  }
}

/** Old watcher records the migration wrote (marked), as opposed to a `watch --stop` of the user's. */
const STOPPED_BY = "grokbot-dispatcher-migration";

function isStateFile(name) {
  return !TRANSIENT_RE.test(name) && name !== MOVED_NOTE && name !== WATCH_PID_FILE;
}

/**
 * The old folder's state files to copy, relative to it: its files and those of the watcher's dry-run
 * folder, without locks, temp files, the note or pid files.
 */
export function legacyStateFiles(from) {
  const out = [];
  // A symlinked state file (kept in a dotfiles repo, say) counts as its target.
  const isFile = (dir, ent) => {
    if (ent.isFile()) return true;
    try {
      return ent.isSymbolicLink() && statSync(path.join(dir, ent.name)).isFile();
    } catch {
      return false;
    }
  };
  const walk = (dir, rel, top) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (isFile(dir, ent)) {
        if (isStateFile(ent.name)) out.push(path.join(rel, ent.name));
      } else if (top && ent.isDirectory() && STATE_SUBDIRS.has(ent.name)) {
        walk(path.join(dir, ent.name), path.join(rel, ent.name), false);
      }
    }
  };
  walk(from, "", true);
  return out.sort();
}

/**
 * Copy one file and read the copy back; returns the source's stat as copied, or null when the source
 * went away meanwhile (a rotated log).
 */
function copyVerified(src, dest) {
  let bytes;
  let times;
  try {
    // Times first: content written after them gets an older time, never newer content an old one.
    times = statSync(src);
    bytes = readFileSync(src);
  } catch (e) {
    if (e?.code === "ENOENT") return null;
    throw e;
  }
  const { atime, mtime } = times;
  writeFileSync(dest, bytes, { flag: "wx", mode: 0o600 });
  if (!readFileSync(dest).equals(bytes)) throw new Error(`the copy of ${src} does not match it`);
  // The watcher reads a corrupt state file's write time as its cutoff: keep the times.
  utimesSync(dest, atime, mtime);
  return times;
}

/**
 * A file's write time may be as coarse as 2 s (FAT, some network shares): one written this close to
 * (or after) its first copy may have changed without its size or time showing it.
 */
const COARSE_MTIME_MS = 2000;

/** Link `dest` to an earlier verified copy when the source hasn't changed since; whether it did. */
function linkUnchanged(src, earlier, dest, was) {
  try {
    const now = statSync(src);
    if (now.size !== was.size || now.mtimeMs !== was.mtimeMs || was.mtimeMs > was.copiedAt - COARSE_MTIME_MS) return false;
    linkSync(earlier, dest);
    return true;
  } catch {
    return false;
  }
}

/**
 * Remove the staging folders a migration that died left next to `to` (they may hold copied tokens).
 * Called with the migration lock held, so none of them is in use.
 */
function removeLeftStaging(to) {
  const parent = path.dirname(to);
  const prefix = `${path.basename(to)}${STAGING_MARK}`;
  let names = [];
  try {
    names = readdirSync(parent).filter((n) => n.startsWith(prefix));
  } catch {
    return;
  }
  for (const name of names) removeStaging(path.join(parent, name));
}

function renameIntoPlace(staging, to, rename = renameSync) {
  // An empty data dir counts as missing; Windows can't rename over a folder, even an empty one.
  const hadEmpty = isEmptyDir(to);
  for (let i = 1; ; i++) {
    try {
      if (isEmptyDir(to)) {
        for (const name of OS_METADATA) rmSync(path.join(to, name), { force: true });
        rmdirSync(to);
      }
      rename(staging, to);
      return;
    } catch (e) {
      // Another process got there first, or a scanner holds a handle in the staging folder for a moment.
      if (i >= RENAME_TRIES || (existsSync(to) && !isEmptyDir(to))) {
        // Giving up: the user's empty folder (a link's target, say) is put back as it was.
        if (hadEmpty && !existsSync(to)) {
          try {
            mkdirSync(to);
          } catch {
            /* ignore */
          }
        }
        throw e;
      }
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
 * be stopped (an isolated watch dir is a test setup, which never stops the real watcher) or its pid
 * file can't be removed.
 * @returns {object[]} the results for the watchers it stopped (`rel`, `pid`, `info`)
 */
function stopLegacyWatchers(from, to, retireOne, mayStop, deps = {}) {
  const stops = retireLegacyWatchers({ from, to, retireOne, mayStop, kill: deps.kill, nowMs: deps.nowMs });
  const blocked = stops.find((stop) => stop.reason === "would-stop");
  if (blocked) {
    throw new Error(`the watcher running from ${blocked.dir} (pid ${blocked.pid}) must stop first; run a command without ${envSource("WATCH_DIR")} once`);
  }
  // Its pid file couldn't be removed: it would keep waking bots next to the new watcher.
  const failed = stops.find((stop) => stop.reason?.startsWith("error:"));
  if (failed) {
    throw new Error(`the watcher running from ${failed.dir} could not be stopped (${failed.reason.slice("error: ".length)}); end it (or fix the folder's permissions) and run the command again`);
  }
  return stops.filter((stop) => stop.retired);
}

/**
 * Copy the old folder's state files into a new staging folder next to `to`, each read back and
 * compared, secrets restricted to the user (where that fails, the copy keeps the ACL it inherits from
 * the user's home, as `auth` does: `unsecured`). Throws (removing the staging folder) when a copy fails.
 * With `previous` (an earlier stageCopy), a file unchanged since (same size and write time) is
 * linked from there instead of copied again.
 */
function stageCopy(from, to, secure, deps, previous = null) {
  const staging = `${to}${STAGING_MARK}${process.pid}-${randomBytes(4).toString("hex")}`;
  const copied = [];
  const unsecured = [];
  const stats = new Map();
  try {
    mkdirSync(staging, { mode: 0o700 });
    for (const rel of legacyStateFiles(from)) {
      const src = path.join(from, rel);
      const dest = path.join(staging, rel);
      mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
      const was = previous?.stats.get(rel);
      if (was && linkUnchanged(src, path.join(previous.staging, rel), dest, was)) {
        stats.set(rel, was);
        if (previous.unsecured.includes(rel)) unsecured.push(rel);
        copied.push(rel);
        continue;
      }
      const st = copyVerified(src, dest);
      if (!st) continue;
      stats.set(rel, { size: st.size, mtimeMs: st.mtimeMs, copiedAt: Date.now() });
      if (SECRET_RE.test(path.basename(rel)) && secure(dest, deps) === false) unsecured.push(rel);
      copied.push(rel);
    }
    return { staging, copied, unsecured, stats };
  } catch (e) {
    removeStaging(staging);
    throw e;
  }
}

export function movedNoteText(to, nowIso) {
  return [
    `grokbot-dispatcher (formerly t3bot) keeps its data in ${to} now.`,
    `The files in this folder were copied there on ${nowIso} and are no longer used by it.`,
    "They were left here so nothing is lost. A watcher still running from here is stopped by grokbot-dispatcher (its pid",
    "file is removed), so a checkout still on the older version should be updated. The copied files can then be deleted",
    "(not any checkout of the tool kept in this folder).",
    "",
  ].join("\n");
}

/** One migration at a time (into any data dir): a second command waits for the first one's result. */
const MIGRATE_LOCK_WAIT_MS = 60_000;
/** A held migration lock counts as stale only once its holder is gone, or after this long. */
const MIGRATE_LOCK_STALE_MS = 60 * 60_000;
/**
 * The migration lock for the old folder `from`: in the user's home folder (not a shared temp folder,
 * where another user could hold it), so a read-only old folder is fine.
 */
function migrateLockPath(from) {
  return path.join(homedir(), `.grokbot-dispatcher-migrate-${createHash("sha256").update(normPath(from)).digest("hex").slice(0, 16)}`);
}

/**
 * Migrate the old folder's state into the data dir if the data dir is missing or empty, once: after
 * that the old folder has the note, and a data dir that is new or empty later (another
 * GROKBOT_DISPATCHER_HOME, a reset) starts empty. Never touches the old files apart from adding the
 * note and stopping a running watcher as `watch --stop` does (its pid file removed, its watch.last.json
 * written). A watcher running from the old folder is stopped
 * only after a full copy has worked (so a copy or permission problem fails while it still runs); once
 * it has exited (or another command stopped it), the files are copied again, as it left them (if that
 * copy fails, the first one is used: complete, without its last writes). One command migrates at a
 * time; one that waited for it finds the work done. Throws (and leaves no data dir) when the first
 * copy fails, when the data dir can't be read as a folder, and when such a watcher may not be stopped (an isolated GROKBOT_DISPATCHER_WATCH_DIR is a
 * test setup, which never stops the real watcher).
 * @param {object} [deps] `from`, `to` (folders), `now()`, `secureSecretFile`, `retireLegacyWatcher`,
 *   `mayStopWatcher`, `kill`, `nowMs`, `exitWaitMs`, `lockPath`, `lockWaitMs`, `renameSync` for tests
 * @returns {{ migrated: boolean, reason?: string, from?: string, to?: string, files?: string[],
 *   unsecured?: string[], stopped?: string[], startWatcher?: boolean }} stopped: the folders (rel, ""
 *   for the watcher) whose old watcher it stopped; startWatcher: the old version ran a watcher, so the
 *   caller starts the new one
 */
export function migrateLegacyData(deps = {}) {
  const from = deps.from ?? legacyDataDir();
  const to = deps.to ?? dataDir();
  let state;
  try {
    state = dirState(to);
    if (state === "missing" && isLink(to)) throw new Error(`it links to ${readlinkSync(to)}, which doesn't exist`);
  } catch (e) {
    throw new Error(`The data folder ${to} can't be used: ${e?.message ?? e}. Point ${DATA_DIR_ENV} at a folder (or unset it).`);
  }
  // The usual case, every command once the data has moved: one look at the data dir.
  if (state === "full") return { migrated: false, reason: "exists" };
  if (samePlace(from, to)) return { migrated: false, reason: "same-dir" };
  try {
    if (dirState(from) !== "full") return { migrated: false, reason: "no-legacy-data" };
  } catch (e) {
    if (e?.code === "ENOTDIR") return { migrated: false, reason: "no-legacy-data" }; // a file: nothing of ours
    throw new Error(`The old data folder ${from} can't be read: ${e?.message ?? e}. Fix its permissions so its files can be copied to ${to}.`);
  }
  try {
    if (existsSync(path.join(from, MOVED_NOTE))) return { migrated: false, reason: "moved-before" };
    const hasPid = legacyWatcherFolders(from).some(({ pidFile }) => existsSync(pidFile));
    if (!hasPid && !legacyStateFiles(from).length) return { migrated: false, reason: "no-legacy-data" };
    return withFileLock(deps.lockPath ?? migrateLockPath(from), () => migrateLocked(from, to, deps), {
      lockWaitMs: deps.lockWaitMs ?? MIGRATE_LOCK_WAIT_MS,
      lockStaleMs: MIGRATE_LOCK_STALE_MS,
    });
  } catch (e) {
    throw new Error(`Could not copy this tool's data from ${from} to ${to}: ${e?.message ?? e}. Nothing was put in place and the files in ${from} are still there; fix the cause and run the command again.`);
  }
}

/** migrateLegacyData's work, with the migration lock held. Throws plain errors. */
function migrateLocked(from, dataTo, deps) {
  // The command this one waited for has done it.
  if (dirState(dataTo) === "full") return { migrated: false, reason: "exists" };
  if (existsSync(path.join(from, MOVED_NOTE))) return { migrated: false, reason: "moved-before" };
  // An empty data dir that is a symlink or junction: the data goes where it points.
  const to = existsSync(dataTo) ? realpathSync.native(dataTo) : dataTo;
  if (existsSync(to) && statSync(to).dev !== statSync(path.dirname(to)).dev) {
    throw new Error(`${dataTo} is a mount point, which can't be replaced by the copied folder; point ${DATA_DIR_ENV} at a folder inside it`);
  }
  const now = deps.now ?? (() => new Date());
  const secure = deps.secureSecretFile ?? secureSecretFile;
  const retire = deps.retireLegacyWatcher ?? retireLegacyWatcher;
  const mayStop = deps.mayStopWatcher ?? !envValue("WATCH_DIR");
  // The old watchers' pid records as they are before anything is copied.
  const watchers = legacyWatcherFolders(from).map((f) => ({ ...f, info: readPidFile({ pidFile: f.pidFile }) }));
  const wasRunning = new Set(watchers.filter((w) => isPidAlive(w.info?.pid, deps)).map((w) => w.rel));
  // Next to the data dir, and (when it is a link) next to the folder it points to.
  for (const dir of new Set([dataTo, to])) removeLeftStaging(dir);
  mkdirSync(path.dirname(to), { recursive: true });
  let staged = null;
  let stops = [];
  try {
    // A watcher that may not be stopped fails it before anything is copied.
    if (!mayStop) stopLegacyWatchers(from, to, retire, false, deps);
    // A full copy while the old watchers still run: if it fails, they keep running.
    staged = stageCopy(from, to, secure, deps);
    stops = stopLegacyWatchers(from, to, retire, mayStop, deps);
    for (const stop of stops) {
      // Its record as it stopped: what it had seen last. Kept at once where any later try copies it
      // from (as `watch --stop` of the old version would), so not even a killed command loses it.
      const w = watchers.find((x) => x.rel === stop.rel);
      if (w && stop.info) w.info = stop.info;
      recordLastWatcher(stop.info, { lastFile: path.join(from, stop.rel, WATCH_LAST_FILE), keepNewer: true, stoppedBy: STOPPED_BY });
    }
    // Stopped here, or by another command (its pid file is gone): once they have exited, copy again,
    // as they left the files. If that copy fails, the first one is complete all the same.
    const stoppedRels = new Set(stops.map((s) => s.rel));
    const gone = watchers.filter((w) => stoppedRels.has(w.rel) || (wasRunning.has(w.rel) && !existsSync(w.pidFile)));
    if (gone.length) {
      const deadline = Date.now() + (deps.exitWaitMs ?? LEGACY_EXIT_WAIT_MS);
      for (;;) {
        const alive = gone.filter((w) => w.info?.pid && isPidAlive(w.info.pid, deps));
        if (!alive.length || Date.now() >= deadline) break;
        // A heartbeat may have written its pid file back just as it was removed: remove it again.
        for (const w of alive) {
          if (readPidFile({ pidFile: w.pidFile })?.pid !== w.info.pid) continue;
          try {
            unlinkSync(w.pidFile);
          } catch {
            /* gone already */
          }
        }
        sleepMs(100);
      }
      let again = null;
      try {
        again = stageCopy(from, to, secure, deps, staged);
      } catch {
        /* keep the first copy */
      }
      if (again) {
        const first = staged;
        staged = again;
        removeStaging(first.staging);
      }
    }
    carryLastWatcher(staged.staging, watchers);
    writeFileSync(path.join(staged.staging, MIGRATION_RECORD), `${JSON.stringify({ from, at: now().toISOString(), files: staged.copied, unsecured: staged.unsecured }, null, 2)}\n`, { mode: 0o600 });
    renameIntoPlace(staged.staging, to, deps.renameSync);
  } catch (e) {
    if (staged) removeStaging(staged.staging);
    // Something else put a data dir in place meanwhile: that one stays.
    let full = false;
    try {
      full = dirState(to) === "full";
    } catch {
      /* report the error that stopped the migration */
    }
    if (full) return { migrated: false, reason: "exists", stopped: stops.map((s) => s.rel), startWatcher: stops.some((s) => s.rel === "") };
    throw e;
  }
  try {
    writeFileSync(path.join(from, MOVED_NOTE), movedNoteText(to, now().toISOString()), "utf8");
  } catch {
    /* only a hint */
  }
  // The old version ran a watcher (running before, or stopped by an earlier, failed try; not one the
  // user stopped): start the new one.
  const oldLast = readLastWatcher({ lastFile: path.join(from, WATCH_LAST_FILE) });
  const stoppedEarlier = oldLast?.stoppedBy === STOPPED_BY;
  const hadWatcher = wasRunning.has("") || stops.some((s) => s.rel === "") || stoppedEarlier;
  if (stoppedEarlier) {
    // Done with: a later copy (README: "To copy again") then follows what the user did since.
    const { stoppedBy, ...rest } = oldLast;
    try {
      writeFileSync(path.join(from, WATCH_LAST_FILE), `${JSON.stringify(rest)}\n`);
    } catch {
      /* only a hint */
    }
  }
  return { migrated: true, from, to, files: staged.copied, unsecured: staged.unsecured, stopped: stops.map((s) => s.rel), startWatcher: hadWatcher };
}
