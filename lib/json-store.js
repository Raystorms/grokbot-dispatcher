import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { isPidAlive } from "./process-util.js";
import { sleep } from "./timeouts.js";

/**
 * JSON state files (the thread store, sent log, read cursors, claims, …) are updated by several
 * grokbot-dispatcher processes at once (a bot runs commands in parallel; the watcher writes too). Each
 * read-modify-write holds `<file>.lock`, and every write goes to a temp file that is renamed over
 * the target, so a reader never sees a half-written file and no update is lost.
 */

/** No read-modify-write takes anywhere near this long; an older lock was left by a crashed process. */
const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 15_000;
const RENAME_RETRY_MS = 2_000;
// Windows: rename over a file another process has open for reading can fail for a moment.
const RETRYABLE = new Set(["EPERM", "EACCES", "EBUSY"]);

/** Block this thread for `n` ms (lock and rename retries, which run in synchronous code). */
export const sleepSync = (n) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, n);

/**
 * Write `text` to a unique temp file and rename it over `file` (atomic on NTFS and POSIX).
 * `deps.beforeRename(tmpPath)` — optional hook called after the temp file is written but before
 * the rename; used by secret writes to secure the temp file. On throw, the temp file is removed.
 * `deps.durable`: the temp file is flushed to disk before the rename and the folder after it, so once
 * this returns a power cut leaves the new file, and one before leaves the old one, never an empty one
 * (for the few writes a crash must not lose: the T3 key and its renewal record).
 */
export function writeAtomic(file, text, deps = {}) {
  const rename = deps.renameSync ?? renameSync;
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  if (deps.durable) {
    const fd = openSync(tmp, "w", deps.mode ?? 0o666);
    try {
      const bytes = Buffer.from(text, "utf8");
      // writeSync may write less than asked (a full disk) without throwing.
      for (let off = 0; off < bytes.length; ) off += writeSync(fd, bytes, off, bytes.length - off);
      fsyncSync(fd);
    } catch (e) {
      closeSync(fd);
      try { unlinkSync(tmp); } catch { /* ignore */ }
      throw e;
    }
    closeSync(fd);
  } else {
    writeFileSync(tmp, text, { encoding: "utf8", ...(deps.mode ? { mode: deps.mode } : {}) });
  }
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
      if (deps.durable) syncFolder(path.dirname(file));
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
      sleepSync(10 + Math.floor(Math.random() * 20));
    }
  }
}

/** Flush a folder's entries (a rename in it) to disk. POSIX only: Windows can't open a folder, and NTFS logs renames. */
function syncFolder(dir) {
  if (process.platform === "win32") return;
  let fd;
  try {
    fd = openSync(dir, "r");
    fsyncSync(fd);
  } catch {
    /* best effort: some file systems refuse to sync a folder */
  } finally {
    if (fd !== undefined) closeSync(fd);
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

/**
 * What tells one version of a state file from the next: every write renames a new file over it (writeAtomic), so its
 * inode changes with each write, and its mtime and size with nearly every one. Null when it is missing.
 */
export function fileIdentity(file) {
  try {
    const st = statSync(file);
    return `${st.ino}:${st.mtimeMs}:${st.size}`;
  } catch {
    return null;
  }
}

/**
 * `{ id, data }` for `file`, where `data` is `read(file)`, kept in `cache` (file -> entry) while the file's identity
 * stays the same, so the same entry object comes back until the file changes. A missing file is read each time and
 * not kept. Treat `data` as read-only.
 */
export function readJsonCached(cache, file, read) {
  const id = fileIdentity(file);
  const kept = cache.get(file);
  if (id !== null && kept?.id === id) return kept;
  const entry = { id, data: read(file) };
  if (id !== null) cache.set(file, entry);
  else cache.delete(file);
  return entry;
}

/** The text of file `f`, or null when it can't be read. */
export const readText = (f) => {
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

/** A lock whose holder crashed: older than `staleMs`, or (after a moment) its process is gone. */
function isStale(token, ageMs, deps, staleMs = LOCK_STALE_MS) {
  if (ageMs > staleMs) return true;
  // An empty lock was left by a crash between open("wx") and the token write: treat as stale.
  if (!token && ageMs > 1000) return true;
  const pid = Number(String(token ?? "").split(":")[0]);
  return ageMs > 1000 && !(deps.pidAlive ?? pidAlive)(pid);
}

/** Create `lock` holding `token`, exclusively; false when another holder has it. */
function tryCreateLock(lock, token) {
  let fd = null;
  try {
    fd = openSync(lock, "wx");
  } catch (e) {
    if (!(e?.code === "EEXIST" || RETRYABLE.has(e?.code))) throw e;
    return false;
  }
  try {
    writeSync(fd, token);
  } finally {
    closeSync(fd);
  }
  return true;
}

/** Break `lock` when its holder is gone (see isStale); a lock that can't be inspected is left alone. */
function breakIfStale(lock, deps, staleMs) {
  try {
    const held = readText(lock);
    const ageMs = Date.now() - statSync(lock).mtimeMs;
    if (held !== null && isStale(held, ageMs, deps, staleMs)) breakStaleLock(lock, held);
  } catch {
    /* released between the open and the stat, or unreadable: retry */
  }
}

/** Remove `lock` only if it is still ours: if it was (wrongly) broken and re-taken, the new holder's stays. */
function releaseLock(lock, token) {
  if (readText(lock) !== token) return;
  try {
    unlinkSync(lock);
  } catch {
    /* ignore */
  }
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
  while (!tryCreateLock(lock, token)) {
    breakIfStale(lock, deps, LOCK_STALE_MS);
    // Checked on every path, so a lock that can't be inspected or removed can't spin forever.
    if (Date.now() > deadline) throw new Error(`${path.basename(file)} is locked by another grokbot-dispatcher process; try again`);
    sleepSync(5 + Math.floor(Math.random() * 20));
  }
  try {
    return fn();
  } finally {
    releaseLock(lock, token);
  }
}

/** A lock held across a slow step is stale this long after its holder's last heartbeat. */
const ASYNC_LOCK_STALE_MS = 2 * 60_000;
/** The holder touches its lock this often while `fn` runs. */
const ASYNC_LOCK_HEARTBEAT_MS = 30_000;
const ASYNC_LOCK_WAIT_MS = 6 * 60_000;
const ASYNC_LOCK_POLL_MS = 200;

/**
 * `withFileLock` for an async `fn` that may take minutes (minting a key: a cold `npx` can download for
 * that long). Waits without blocking the event loop, and the holder touches the lock every
 * `heartbeatMs` while `fn` runs, so a slow holder is never taken for a crashed one: a lock is stale
 * when its process is gone or nothing touched it for `staleMs`. Same lock file and release rule as
 * withFileLock (`<file>.lock`; only the holder's own lock is removed).
 */
export async function withFileLockAsync(file, fn, deps = {}) {
  const lock = `${file}.lock`;
  const staleMs = deps.staleMs ?? ASYNC_LOCK_STALE_MS;
  const deadline = Date.now() + (deps.lockWaitMs ?? ASYNC_LOCK_WAIT_MS);
  const pollMs = deps.pollMs ?? ASYNC_LOCK_POLL_MS;
  const token = `${process.pid}:${randomBytes(6).toString("hex")}`;
  mkdirSync(path.dirname(file), { recursive: true });
  while (!tryCreateLock(lock, token)) {
    breakIfStale(lock, deps, staleMs);
    if (Date.now() > deadline) throw new Error(`${path.basename(file)} is locked by another grokbot-dispatcher process; try again`);
    await sleep(pollMs + Math.floor(Math.random() * pollMs));
  }
  const heartbeat = setInterval(() => {
    if (readText(lock) !== token) return;
    try {
      const now = new Date();
      utimesSync(lock, now, now);
    } catch {
      /* gone meanwhile */
    }
  }, deps.heartbeatMs ?? ASYNC_LOCK_HEARTBEAT_MS);
  heartbeat.unref?.();
  try {
    return await fn();
  } finally {
    clearInterval(heartbeat);
    releaseLock(lock, token);
  }
}

/**
 * Read a JSON file about to be rewritten (call with its lock held). Missing or empty: `empty()`.
 * Present but not valid JSON: throws, because rewriting it would wipe every record in it; unless the caller gives
 * `corrupt`, for a file that only holds what can be had again. One that can't be read throws either way.
 */
export function readJsonForUpdate(file, empty = () => ({}), { corrupt } = {}) {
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
    if (corrupt) return corrupt();
    throw new Error(`${path.basename(file)} is not valid JSON; fix or delete it: ${file}`);
  }
  return data && typeof data === "object" && !Array.isArray(data) ? data : empty();
}

/**
 * Locked read-modify-write of a JSON file: `fn(data)` mutates `data`, which is then written back.
 * A file that exists but can't be parsed is not overwritten (that would wipe every record in it):
 * the update fails instead, unless `corrupt` says what it counts as (readJsonForUpdate).
 * @returns {unknown} what `fn` returned
 */
export function updateJsonFile(file, fn, { empty = () => ({}), corrupt, ...deps } = {}) {
  return withFileLock(
    file,
    () => {
      const data = readJsonForUpdate(file, empty, { corrupt });
      const before = JSON.stringify(data);
      const result = fn(data);
      if (JSON.stringify(data) !== before) writeJsonAtomic(file, data, { ...deps, pretty: true });
      return result;
    },
    deps,
  );
}
