import { closeSync, constants as fsConstants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, renameSync, unlinkSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import { hookInboxDir } from "../paths.js";
import { writeAtomic } from "../json-store.js";
import { redactStrict } from "../redact.js";

/**
 * Hook wake intake: a CLI backend's sessions run the CLI's own hooks, which report what happened by dropping one
 * small JSON file per event in the backend's inbox (lib/paths.js `hookInboxDir`; the `hook` command writes them
 * with writeHookEvent). The backend's watcher lane drains the inbox (drainHookEvents, through
 * lib/sessions/session-feed.js) and turns the events into the session's state, so they wake the bot as a T3
 * thread's turns do.
 *
 * File: `<ms>-<20 digits>-<8 hex>.json` (written at `<ms>`, then the system's monotonic clock in ns, so events
 * written in one millisecond keep their order; then random) holding `{ v: 1, event, sessionId, at, promptId?, message?, approval? }`.
 * - `event`: one of HOOK_EVENTS; any other is dropped.
 * - `sessionId`: the CLI's id for the session. It only selects a session the registry already has (one
 *   registered for the inbox's backend); it is never part of a path, and nor is anything else in the file.
 * - `promptId` (prompt-submitted): promptDigest of the prompt. The prompt itself is never written.
 * - `message` (turn-ended): the turn's last assistant message, redacted (redactStrict) and cut to HOOK_MESSAGE_MAX.
 * - `approval` (approval-requested): `{ kind, detail? }`, `detail` redacted and cut to HOOK_DETAIL_MAX, one line.
 * A file over HOOK_EVENT_MAX_BYTES, one that isn't a regular file, isn't JSON or doesn't have this shape is
 * deleted unread or unused. Reading takes a file over by renaming it (`.claim-<name>`) first, so two watchers
 * never apply one event twice.
 */

export const HOOK_EVENTS = Object.freeze(["turn-ended", "approval-requested", "prompt-submitted", "session-ended"]);
export const APPROVAL_KINDS = Object.freeze(["command", "file-change", "file-read", "other"]);
export const HOOK_EVENT_MAX_BYTES = 8 * 1024;
export const HOOK_MESSAGE_MAX = 4000;
export const HOOK_DETAIL_MAX = 300;
/** An inbox holding this many events takes no more until the watcher drains it. */
export const HOOK_INBOX_MAX_FILES = 500;
/** One drain reads at most this many events (the rest wait for the next one). */
export const HOOK_DRAIN_MAX = 200;
/**
 * An event for a session the registry doesn't have yet is kept this long: the CLI's first hooks can fire before
 * the launch that started it has recorded the session.
 */
export const UNMATCHED_EVENT_KEEP_MS = 2 * 60_000;
/** A claimed file this old was left by a watcher that died while reading it. */
const CLAIM_STALE_MS = 10 * 60_000;

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const EVENT_FILE_RE = /^(\d{13})-\d{20}-[0-9a-f]{8}\.json$/;
/** writeAtomic's temp file for an event file (lib/json-store.js). */
const TEMP_FILE_RE = /^(\d{13})-\d{20}-[0-9a-f]{8}\.json\.\d+\.[0-9a-f]+\.tmp$/;
const CLAIM_PREFIX = ".claim-";
const PROMPT_ID_RE = /^sha256:[0-9a-f]{64}$/;
const NO_FOLLOW = fsConstants.O_NOFOLLOW ?? 0;

function badEvent(message) {
  const err = new Error(message);
  err.code = "bad-hook-event";
  return err;
}

/**
 * The id a prompt is known by in the sent log and the session's activity: a digest of its text (line ends
 * and surrounding white space ignored), so neither the event file nor the state holds the prompt.
 */
export function promptDigest(text) {
  const norm = String(text ?? "").replace(/\r\n?/g, "\n").trim();
  return `sha256:${createHash("sha256").update(norm, "utf8").digest("hex")}`;
}

/** Free text from a hook, made safe to keep: cut, redacted, cut again (redaction can lengthen it a little). */
function safeText(value, max, { oneLine = false } = {}) {
  if (typeof value !== "string") return null;
  let s = value.slice(0, max + 256);
  if (oneLine) s = s.replace(/\s+/g, " ");
  s = redactStrict(s.trim()).slice(0, max).replace(/[\uD800-\uDBFF]$/, "");
  return s || null;
}

const isoOr = (v, fallback) => (typeof v === "string" && Number.isFinite(Date.parse(v)) ? new Date(Date.parse(v)).toISOString() : fallback);

/** The event as it is kept: only the known fields, each checked, made safe and bounded; null when unusable. */
function cleanEvent(raw, fallbackAt) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (raw.v !== 1 || !HOOK_EVENTS.includes(raw.event)) return null;
  if (typeof raw.sessionId !== "string" || !SESSION_ID_RE.test(raw.sessionId)) return null;
  const out = { event: raw.event, sessionId: raw.sessionId, at: isoOr(raw.at, fallbackAt) };
  if (raw.event === "prompt-submitted" && typeof raw.promptId === "string" && PROMPT_ID_RE.test(raw.promptId)) out.promptId = raw.promptId;
  if (raw.event === "turn-ended") {
    const message = safeText(raw.message, HOOK_MESSAGE_MAX);
    if (message) out.message = message;
  }
  if (raw.event === "approval-requested") {
    const kind = APPROVAL_KINDS.includes(raw.approval?.kind) ? raw.approval.kind : "other";
    const detail = safeText(raw.approval?.detail, HOOK_DETAIL_MAX, { oneLine: true });
    out.approval = { kind, ...(detail ? { detail } : {}) };
  }
  return out;
}

/** Inbox entries, or none when the folder doesn't exist yet. */
function listInbox(dir) {
  try {
    return readdirSync(dir);
  } catch (e) {
    if (e?.code === "ENOENT") return [];
    throw e;
  }
}

/**
 * Write one event to `backend`'s inbox (the `hook` command). `prompt` is turned into its digest, `message` and
 * `approval.detail` are redacted and cut; nothing else from the caller goes into the file.
 * @param {{ backend: string, event: string, sessionId: string, at?: string, prompt?: string, message?: string,
 *   approval?: { kind?: string, detail?: string } }} spec
 * @param {{ now?: () => number }} [deps]
 * @returns {{ id: string }} the event file's name
 */
export function writeHookEvent(spec, deps = {}) {
  const nowMs = deps.now ? deps.now() : Date.now();
  const dir = hookInboxDir(spec?.backend);
  if (!HOOK_EVENTS.includes(spec?.event)) throw badEvent(`A hook event is one of ${HOOK_EVENTS.join(", ")}`);
  if (typeof spec.sessionId !== "string" || !SESSION_ID_RE.test(spec.sessionId)) throw badEvent("A hook event needs the session id (letters, digits and . _ : -)");
  const raw = { v: 1, event: spec.event, sessionId: spec.sessionId, at: isoOr(spec.at, new Date(nowMs).toISOString()) };
  if (spec.event === "prompt-submitted" && typeof spec.prompt === "string") raw.promptId = promptDigest(spec.prompt);
  if (spec.event === "turn-ended") raw.message = spec.message;
  if (spec.event === "approval-requested") raw.approval = spec.approval ?? {};
  const event = cleanEvent(raw, raw.at);
  const file = { v: 1, ...event };
  let text = JSON.stringify(file);
  // Within the cap however the message escapes (JSON makes a control character six bytes).
  while (Buffer.byteLength(text, "utf8") > HOOK_EVENT_MAX_BYTES && file.message) {
    file.message = file.message.slice(0, Math.floor(file.message.length * 0.8)).replace(/[\uD800-\uDBFF]$/, "");
    text = JSON.stringify(file);
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (listInbox(dir).filter((n) => EVENT_FILE_RE.test(n)).length >= HOOK_INBOX_MAX_FILES) {
    const err = new Error(`The ${spec.backend} hook inbox is full (${HOOK_INBOX_MAX_FILES} events): is the watcher running?`);
    err.code = "hook-inbox-full";
    throw err;
  }
  const id = `${String(nowMs).padStart(13, "0")}-${String(process.hrtime.bigint()).padStart(20, "0")}-${randomBytes(4).toString("hex")}.json`;
  writeAtomic(path.join(dir, id), `${text}\n`, { mode: 0o600 });
  return { id };
}

/** A claimed file's JSON, or null: not a regular file (a link is never followed), too big, unreadable. */
function readEventFile(file) {
  let fd;
  try {
    if (!lstatSync(file).isFile()) return null;
    fd = openSync(file, fsConstants.O_RDONLY | NO_FOLLOW);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > HOOK_EVENT_MAX_BYTES) return null;
    const buf = Buffer.alloc(HOOK_EVENT_MAX_BYTES + 1);
    let len = 0;
    for (let n; len < buf.length && (n = readSync(fd, buf, len, buf.length - len, null)) > 0; ) len += n;
    if (len > HOOK_EVENT_MAX_BYTES) return null;
    return JSON.parse(buf.subarray(0, len).toString("utf8"));
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const removeFile = (file) => {
  try {
    unlinkSync(file);
  } catch {
    /* gone already */
  }
};

/**
 * Take the events waiting in `backend`'s inbox, oldest first, and hand the usable ones to `apply`. Once `apply`
 * returns, their files are deleted; if it throws, they are put back for the next drain (and the error is thrown).
 * Unusable files are deleted. An event for a session `isKnown` doesn't know is put back while younger than
 * UNMATCHED_EVENT_KEEP_MS, then deleted.
 * @param {string} backend
 * @param {{ apply: (events: object[]) => void, isKnown?: (sessionId: string) => boolean, now?: () => number,
 *   max?: number }} opts
 * @returns {{ applied: number, dropped: number }}
 */
export function drainHookEvents(backend, { apply, isKnown = () => true, now = () => Date.now(), max = HOOK_DRAIN_MAX }) {
  const dir = hookInboxDir(backend);
  const nowMs = now();
  const names = listInbox(dir);
  // What a writer or reader that died part way left: a claim never applied, a temp file never renamed.
  for (const n of names) {
    const m = n.startsWith(CLAIM_PREFIX) ? EVENT_FILE_RE.exec(n.slice(CLAIM_PREFIX.length)) : TEMP_FILE_RE.exec(n);
    if (m && nowMs - Number(m[1]) > CLAIM_STALE_MS) removeFile(path.join(dir, n));
  }
  const waiting = names.filter((n) => EVENT_FILE_RE.test(n)).sort().slice(0, max);
  const taken = [];
  const putBack = [];
  let dropped = 0;
  for (const name of waiting) {
    const file = path.join(dir, name);
    const claim = path.join(dir, `${CLAIM_PREFIX}${name}`);
    try {
      // Not a file or a link (a folder named like one): left alone, never read.
      const st = lstatSync(file);
      if (!st.isFile() && !st.isSymbolicLink()) continue;
      renameSync(file, claim);
    } catch {
      continue; // another watcher took it, or it is gone
    }
    const stamp = Number(EVENT_FILE_RE.exec(name)[1]);
    const event = cleanEvent(readEventFile(claim), new Date(stamp).toISOString());
    if (!event) {
      dropped++;
      removeFile(claim);
    } else if (!isKnown(event.sessionId)) {
      if (nowMs - stamp < UNMATCHED_EVENT_KEEP_MS) putBack.push({ file, claim });
      else {
        dropped++;
        removeFile(claim);
      }
    } else {
      taken.push({ file, claim, event: { id: name, ...event } });
    }
  }
  const restore = (list) => {
    for (const { file, claim } of list) {
      try {
        renameSync(claim, file);
      } catch {
        removeFile(claim);
      }
    }
  };
  restore(putBack);
  if (!taken.length) return { applied: 0, dropped };
  try {
    apply(taken.map((t) => t.event));
  } catch (e) {
    restore(taken);
    throw e;
  }
  for (const { claim } of taken) removeFile(claim);
  return { applied: taken.length, dropped };
}
