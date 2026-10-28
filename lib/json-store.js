import { closeSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { isPidAlive } from "./process-util.js";

/**
 * Per-bot JSON files (sent log, thread log, read cursors, claims, …) are updated by several
 * grokbot-dispatcher processes at once (a bot runs commands in parallel; the watcher writes too). Each
 * read-modify-write holds `<file>.lock`, and every write goes to a temp file that is renamed over
 * the target, so a reader never sees a half-written file and no update is lost.
 */

/** No read-modify-write takes anywhere near this long; an older lock was left by a crashed process. */
export const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 15_000;
const RENAME_RETRY_MS = 2_000;
// Windows: rename over a file another process has open for reading can fail for a moment.
const RETRYABLE = new Set(["EPERM", "EACCES", "EBUSY"]);

const sleepMs = (n) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, n);

/**
 * Write `text` to a unique temp file and rename it over `file` (atomic on NTFS and POSIX).
 * `deps.beforeRename(tmpPath)` — optional hook called after the temp file is written but before
 * the rename; used by secret writes to secure the temp file. On throw, the temp file is removed.
 */
export function writeAtomic(file, text, deps = {}) {
  const rename = deps.renameSync ?? renameSync;
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, text, { encoding: "utf8", ...(deps.mode ? { mode: deps.mode } : {}) });
  if (deps.beforeRename) {
    try {
      deps.beforeRename(tmp);
    } catch (e) {
      try { unlinkSync(tmp); } catch { /* ignore */ }
      throw e;
    }
  }
  const deadline = Date.now() + RENAME_RETRY_MS;
  for (;;) {
    try {
      rename(tmp, file);
      return;
    } catch (e) {
      if (!RETRYABLE.has(e?.code) || Date.now() > deadline) {
        try {
          unlinkSync(tmp);
        } catch {
          /* ignore */
        }
        throw e;
      }
      sleepMs(10 + Math.floor(Math.random() * 20));
    }
  }
}

/**
 * `writeAtomic` of `data` as JSON plus a newline; `pretty` indents it two spaces. Other options
 * (`mode`, `beforeRename`, …) go to `writeAtomic`.
 */
export function writeJsonAtomic(file, data, { pretty = false, ...deps } = {}) {
  writeAtomic(file, `${pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data)}\n`, deps);
}

/**
 * Lockless read of a JSON state file (writers rename whole files over it, so it is never half
 * written). Missing: `empty()`. Unreadable or not valid JSON: `corrupt()` (default `empty`), so a
 * reader never throws on a damaged file. The parsed value is returned as is; callers check its shape.
 */
export function readJsonSafe(file, empty = () => null, { corrupt = empty } = {}) {
  if (!existsSync(file)) return empty();
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return corrupt();
  }
}

const readText = (f) => {
  try {
    return readFileSync(f, "utf8");
  } catch {
    return null;
  }
};

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true; // unknown: rely on age alone
  return isPidAlive(pid);
}

/** A lock whose holder crashed: older than LOCK_STALE_MS, or (after a moment) its process is gone. */
function isStale(token, ageMs, deps) {
  if (ageMs > LOCK_STALE_MS) return true;
  const pid = Number(String(token ?? "").split(":")[0]);
  return ageMs > 1000 && !(deps.pidAlive ?? pidAlive)(pid);
}

/**
 * Remove a stale lock without ever removing a fresh one: the lock is renamed to a private name
 * (atomic, so only one breaker gets it), and if what was taken is not the lock judged stale (its
 * holder released it and someone else locked in between), it is put back with an exclusive link.
 */
export function breakStaleLock(lock, staleToken) {
  const grabbed = `${lock}.${process.pid}.${randomBytes(4).toString("hex")}.break`;
  try {
    renameSync(lock, grabbed);
  } catch {
    return; // gone already, or another breaker took it
  }
  if (readText(grabbed) !== staleToken) {
    try {
      linkSync(grabbed, lock);
    } catch {
      /* someone locked meanwhile; the taken holder's release won't remove theirs (token check) */
    }
  }
  try {
    unlinkSync(grabbed);
  } catch {
    /* ignore */
  }
}

/** Run `fn` while holding `<file>.lock` (created exclusively; waits for other holders). */
export function withFileLock(file, fn, deps = {}) {
  const lock = `${file}.lock`;
  const deadline = Date.now() + (deps.lockWaitMs ?? LOCK_WAIT_MS);
  const token = `${process.pid}:${randomBytes(6).toString("hex")}`;
  mkdirSync(path.dirname(file), { recursive: true });
  for (;;) {
    let fd = null;
    try {
      fd = openSync(lock, "wx");
    } catch (e) {
      if (!(e?.code === "EEXIST" || RETRYABLE.has(e?.code))) throw e;
    }
    if (fd !== null) {
      try {
        writeSync(fd, token);
      } finally {
        closeSync(fd);
      }
      break;
    }
    try {
      const held = readText(lock);
      const ageMs = Date.now() - statSync(lock).mtimeMs;
      if (held !== null && isStale(held, ageMs, deps)) breakStaleLock(lock, held);
    } catch {
      /* released between the open and the stat, or unreadable: retry below */
    }
    // Checked on every path, so a lock that can't be inspected or removed can't spin forever.
    if (Date.now() > deadline) throw new Error(`${path.basename(file)} is locked by another grokbot-dispatcher process; try again`);
    sleepMs(5 + Math.floor(Math.random() * 20));
  }
  try {
    return fn();
  } finally {
    // Only our own lock: if it was (wrongly) broken and re-taken, the new holder's stays.
    if (readText(lock) === token) {
      try {
        unlinkSync(lock);
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * Read a JSON file about to be rewritten (call with its lock held). Missing or empty: `empty()`.
 * Present but not valid JSON: throws, because rewriting it would wipe every record in it.
 */
export function readJsonForUpdate(file, empty = () => ({})) {
  let raw = null;
  try {
    raw = readFileSync(file, "utf8");
  } catch (e) {
    if (e?.code !== "ENOENT") throw e;
  }
  if (raw === null || raw.trim() === "") return empty();
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(`${path.basename(file)} is not valid JSON; fix or delete it: ${file}`);
  }
  return data && typeof data === "object" && !Array.isArray(data) ? data : empty();
}

/**
 * Locked read-modify-write of a JSON file: `fn(data)` mutates `data`, which is then written back.
 * A file that exists but can't be parsed is not overwritten (that would wipe every record in it):
 * the update fails instead.
 * @returns {unknown} what `fn` returned
 */
export function updateJsonFile(file, fn, { empty = () => ({}), ...deps } = {}) {
  return withFileLock(
    file,
    () => {
      const data = readJsonForUpdate(file, empty);
      const before = JSON.stringify(data);
      const result = fn(data);
      if (JSON.stringify(data) !== before) writeJsonAtomic(file, data, { ...deps, pretty: true });
      return result;
    },
    deps,
  );
}
