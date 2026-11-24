import { PERSIST_COALESCE_MS } from "./constants.js";

/**
 * The state-file writes of the watcher core. The state file is written once per burst of changes (a pass, a stream
 * chunk), not once per change. The watcher flushes what is pending before each pid-record write and on exit
 * (`watch --stop` and a replacing start included: they ask it to exit, see exitWhenStopped), so the file is never behind
 * what the pid record says was seen. It is not flushed after a crash, once a successor owns the file, or when a watcher
 * that doesn't answer a stop is killed on Windows: the file is then as it was a moment earlier. Written at once
 * (persistNow) where the file must not lag what went out: a recorded wake (a restart must not send it again), a change
 * kept before it is sent, a handback (takeover.json has it).
 *
 * @param {object} opts
 * @param {() => boolean | void} opts.persist write the state file now (false: the write failed)
 * @param {() => boolean} [opts.ownsState] false once another watcher owns the state file: a gathered write is dropped
 * @param {number | (() => number | undefined)} [opts.coalesceMs] how long changes are gathered into one write
 *   (PERSIST_COALESCE_MS when unset); a function is read on each burst
 * @param {(event: string, fields?: object) => void} opts.log
 */
export function createPersist({ persist, ownsState, coalesceMs, log }) {
  let persistTimer = null;
  /** @returns {boolean | undefined} false when the write failed (what persist says) */
  function persistNow() {
    clearTimeout(persistTimer);
    persistTimer = null;
    return persist();
  }
  /** The gathered write: dropped once another watcher owns the state file (written over it, it would undo its records). */
  function writePending() {
    clearTimeout(persistTimer);
    persistTimer = null;
    if (!ownsState || ownsState()) persist();
    else log("state-write-skipped-not-owner");
  }
  function schedulePersist() {
    if (persistTimer) return;
    const ms = typeof coalesceMs === "function" ? coalesceMs() : coalesceMs;
    persistTimer = setTimeout(writePending, ms ?? PERSIST_COALESCE_MS);
    // A pending write never keeps the process up: the watcher flushes it on exit.
    persistTimer.unref?.();
  }
  /** Write what is pending now (before a pid-record write, on exit); nothing when nothing is. */
  function flushPersist() {
    if (persistTimer) writePending();
  }
  return { persistNow, schedulePersist, flushPersist };
}
