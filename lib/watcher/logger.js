/** The watcher log (watch.log): one JSON line per event, rotated by size. */
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import path from "node:path";
import { redactSecrets } from "../redact.js";
import { watcherLogPath } from "../paths.js";

const LOG_MAX_BYTES = 1_000_000;
/** Rotated logs kept: watch.log.1 (newest) to watch.log.5. */
export const LOG_KEEP = 5;
const LOG_ERROR_MAX = 4000;

/** One log line. Ids and status stay readable; only free-text error fields are redacted. */
export function formatLogLine(event, fields = {}, nowIso = new Date().toISOString()) {
  const safe = { ...fields };
  // Cut first: an error can carry a whole response body, and redaction time grows with the text.
  if (safe.error != null) safe.error = redactSecrets(String(safe.error).slice(0, LOG_ERROR_MAX));
  return JSON.stringify({ ...safe, at: nowIso, pid: process.pid, event });
}

/** Shift `file.1`..`file.<keep - 1>` up one (the oldest drops off), then `file` becomes `file.1`. */
function rotateLog(file, keep) {
  for (let i = keep - 1; i >= 1; i--) {
    try {
      renameSync(`${file}.${i}`, `${file}.${i + 1}`);
    } catch {
      /* not there yet */
    }
  }
  renameSync(file, `${file}.1`);
}

/** The log's size in bytes; 0 when there is no file yet. */
function sizeOf(file) {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

/**
 * A logger for `file`. It makes the folder once and counts the file's size as it appends, asking the file system
 * only at the start and when the count passes `maxBytes` (the file may have been rotated or emptied meanwhile, so
 * the size is read again before it rotates).
 */
export function makeLogger(file = watcherLogPath(), { maxBytes = LOG_MAX_BYTES, keep = LOG_KEEP } = {}) {
  let size = null;
  let folderMade = false;
  const makeFolder = () => mkdirSync(path.dirname(file), { recursive: true });
  return (event, fields = {}) => {
    try {
      const line = `${formatLogLine(event, fields)}\n`;
      if (!folderMade) {
        makeFolder();
        folderMade = true;
      }
      if (size === null || size > maxBytes) {
        size = sizeOf(file);
        if (size > maxBytes) {
          try {
            rotateLog(file, keep);
            size = 0;
          } catch {
            /* tried again with the next line */
          }
        }
      }
      try {
        appendFileSync(file, line, "utf8");
      } catch (e) {
        if (e?.code !== "ENOENT") throw e;
        // The folder was removed since: make it again, and the file starts over.
        makeFolder();
        size = 0;
        appendFileSync(file, line, "utf8");
      }
      size += Buffer.byteLength(line);
    } catch {
      /* logging must never crash the watcher */
    }
  };
}
