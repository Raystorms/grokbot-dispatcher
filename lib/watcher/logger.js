/** The watcher log (watch.log): one JSON line per event, rotated by size. */
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import path from "node:path";
import { redactSecrets } from "../cli/output.js";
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

export function makeLogger(file = watcherLogPath(), { maxBytes = LOG_MAX_BYTES, keep = LOG_KEEP } = {}) {
  return (event, fields = {}) => {
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      try {
        if (statSync(file).size > maxBytes) rotateLog(file, keep);
      } catch {
        /* no file yet */
      }
      appendFileSync(file, `${formatLogLine(event, fields)}\n`, "utf8");
    } catch {
      /* logging must never crash the watcher */
    }
  };
}
