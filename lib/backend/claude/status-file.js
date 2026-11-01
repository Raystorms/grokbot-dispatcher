import { closeSync, constants as fsConstants, fstatSync, openSync, readdirSync, readSync } from "node:fs";
import path from "node:path";
import { isPidAlive } from "../../process-util.js";
import { claudeConfigDir } from "./transcript.js";

/**
 * Claude Code's own status file for each of its running processes (checked against 2.1.314 and 2.1.316 on macOS):
 * `<config dir>/sessions/<pid>.json`, written by the process itself and deleted when it exits cleanly. It holds
 * `pid`, `sessionId`, `kind` (`bg` for a background session, with `jobId`: the short id `claude agents` shows and
 * `attach` takes; `interactive` for a terminal one), `status` (`busy`, `idle`, `waiting`, with `waitingFor` when it
 * waits: `permission prompt`, …) and `statusUpdatedAt` (ms; set when the status changes, not a heartbeat). Reading
 * these files needs no process, so the watcher looks at them every few seconds where `claude agents --json` would
 * start one each time (lib/backend/claude/reconcile.js).
 *
 * A process that was killed leaves its file behind, so a file counts only while its pid is alive. A just-started
 * process writes its file before its first status. The folder also holds other files (`<pid>.<hash>.key`), which are
 * never read. Read defensively: only `<digits>.json` files that are regular files (a link is never followed), each at
 * most FILE_MAX_BYTES, whose `pid` is the one in the name and with a string `sessionId`; only the fields below are
 * kept, in the shape of agents.js agentEntry. Two live records of one session (a killed process's file whose pid
 * another process got, beside the session's new one): the one started last. A lone killed process's file whose pid
 * another process got still reads as running: telling them apart would take a process per look.
 */

/** A folder holding more status files than this isn't read (its answer would be partial). */
export const STATUS_FILES_MAX = 2000;
const FILE_MAX_BYTES = 64 * 1024;
const STR_MAX = 300;
const FILE_RE = /^([1-9]\d{0,9})\.json$/;

/** Opened without following a link, and without waiting on a pipe (fstat then says it isn't a file). */
const OPEN_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);

const str = (v) => (typeof v === "string" && v ? v.slice(0, STR_MAX) : null);

/** The folder Claude Code keeps its status files in. */
export const statusFileDir = (env = process.env) => path.join(claudeConfigDir(env), "sessions");

/** One status file's record as kept (or null when it isn't one): `kind` `bg` reads as `background`, as `claude agents` says it. */
export function statusEntry(raw, pid) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (raw.pid !== pid) return null;
  const sessionId = str(raw.sessionId);
  if (!sessionId) return null;
  const kind = str(raw.kind);
  return {
    id: kind === "bg" ? str(raw.jobId) : null,
    sessionId,
    kind: kind === "bg" ? "background" : kind,
    name: null,
    cwd: null,
    state: null,
    status: str(raw.status),
    waitingFor: str(raw.waitingFor),
    pid,
    startedAt: Number.isFinite(raw.startedAt) ? raw.startedAt : null,
    statusAt: Number.isFinite(raw.statusUpdatedAt) ? raw.statusUpdatedAt : null,
  };
}

/**
 * The records of Claude Code's running processes (any kind; a record whose pid is gone is left out), or null when
 * the files can't answer: no folder (a Claude Code that keeps none, or none ever ran), one that can't be listed, more
 * than STATUS_FILES_MAX files, or a status file that can't be read or isn't one (a file deleted meanwhile is just
 * gone). A record may have no `status` yet (just started, or a Claude Code that writes none): the caller decides.
 * @param {{ dir?: string, isPidAlive?: (pid: number) => boolean }} [opts]
 * @returns {object[] | null}
 */
export function readStatusFiles({ dir = statusFileDir(), isPidAlive: alive = isPidAlive } = {}) {
  let names;
  try {
    names = readdirSync(dir).filter((n) => FILE_RE.test(n));
  } catch {
    return null;
  }
  if (names.length > STATUS_FILES_MAX) return null;
  const out = [];
  for (const name of names) {
    const pid = Number(FILE_RE.exec(name)[1]);
    if (!alive(pid)) continue;
    let text;
    try {
      text = readSmallFile(path.join(dir, name));
    } catch (e) {
      if (e?.code === "ENOENT") continue;
      return null;
    }
    if (text === null) return null;
    let entry;
    try {
      entry = statusEntry(JSON.parse(text), pid);
    } catch {
      return null;
    }
    if (!entry) return null;
    out.push(entry);
  }
  // One record per session: the one started last.
  const newest = new Map();
  for (const e of out) {
    const prev = newest.get(e.sessionId);
    if (!prev || (e.startedAt ?? -Infinity) > (prev.startedAt ?? -Infinity)) newest.set(e.sessionId, e);
  }
  return out.filter((e) => newest.get(e.sessionId) === e);
}

/** A regular file's text, at most FILE_MAX_BYTES (null when it is more, or not a regular file); throws when it can't be opened. */
function readSmallFile(file) {
  const fd = openSync(file, OPEN_FLAGS);
  try {
    if (!fstatSync(fd).isFile()) return null;
    const buf = Buffer.alloc(FILE_MAX_BYTES + 1);
    let len = 0;
    for (let n; len < buf.length && (n = readSync(fd, buf, len, buf.length - len, null)) > 0; ) len += n;
    return len > FILE_MAX_BYTES ? null : buf.subarray(0, len).toString("utf8");
  } finally {
    closeSync(fd);
  }
}
