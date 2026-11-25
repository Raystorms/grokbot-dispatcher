import { closeSync, constants as fsConstants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, renameSync, unlinkSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import { hookInboxDir } from "../paths.js";
import { writeAtomic } from "../json-store.js";
import { redactStrict } from "../redact.js";
import { WAKE_MESSAGE_MAX_BYTES } from "../wake/message.js";

/**
 * Hook wake intake: a CLI backend's sessions run the CLI's own hooks, which report what happened by dropping one
 * small JSON file per event in the backend's inbox (lib/paths.js `hookInboxDir`; the `hook` command writes them
 * with writeHookEvent). The backend's watcher lane drains the inbox (claimHookEvents, through
 * lib/sessions/session-feed.js) and turns the events into the session's state, so they wake the bot as a T3
 * thread's turns do.
 *
 * File: `<ms>-<20 digits>-<8 hex>.json` (written at `<ms>`, then the system's monotonic clock in ns, so events
 * written in one millisecond keep their order; then random) holding `{ v: 1, event, sessionId, at, promptId?, message?, outcome?, approval? }`.
 * - `event`: one of HOOK_EVENTS; any other is dropped.
 * - `sessionId`: the CLI's id for the session. It only selects a session the registry already has (one
 *   registered for the inbox's backend); it is never part of a path, and nor is anything else in the file.
 * - `promptId` (prompt-submitted): promptDigest of the prompt. The prompt itself is never written.
 * - `message` (turn-ended): the turn's last assistant message, redacted (redactStrict) and whole, with no length cap of
 *   its own; only one too big for the file (HOOK_EVENT_MAX_BYTES) is cut to fit (for this file only), and then
 *   `messageTruncated: true` and `messageChars` (its whole redacted length) say so: the wake leaves that message out
 *   (a message is never sent cut, lib/wake/message.js) and names the `read` that gets it.
 * - `outcome` (turn-ended): how the turn ended, one of TURN_OUTCOMES other than "completed" (left out: completed).
 * - `approval` (approval-requested): `{ kind, detail? }`, `detail` redacted and cut to HOOK_DETAIL_MAX, one line.
 * A file over HOOK_EVENT_MAX_BYTES, one that isn't a regular file, isn't JSON or doesn't have this shape is
 * deleted unread or unused. A drain runs under the session registry's lock and takes a file over by renaming it
 * (`.claim-<name>`) first; the file is deleted once its event is applied. A claim a dead watcher left is taken
 * again, and the session feed applies an event id once, so an event is neither lost nor applied twice.
 */

/** `approval-resolved`: the pending approval was answered (by any client of the session), the turn goes on. */
export const HOOK_EVENTS = Object.freeze(["turn-ended", "approval-requested", "approval-resolved", "prompt-submitted", "session-ended"]);
/** How a turn ended (`turn-ended`'s `outcome`): the run status the watcher sees. */
export const TURN_OUTCOMES = Object.freeze(["completed", "interrupted", "failed"]);
export const APPROVAL_KINDS = Object.freeze(["command", "file-change", "file-read", "other"]);
/**
 * The most an event file holds: room for any message a wake carries whole (WAKE_MESSAGE_MAX_BYTES, lib/wake/
 * message.js) and the event's few other fields, so a CLI session's report reaches the bot as whole as a T3 thread's.
 * A message that escapes to more is cut to fit and marked: the wake leaves it out.
 */
export const HOOK_EVENT_MAX_BYTES = WAKE_MESSAGE_MAX_BYTES + 8 * 1024;
export const HOOK_DETAIL_MAX = 300;
/** An inbox holding this many events takes no more until the watcher drains it. */
export const HOOK_INBOX_MAX_FILES = 500;
/** One drain reads at most this many events (the rest wait for the next one). */
export const HOOK_DRAIN_MAX = 100;
/**
 * An event for a session the registry doesn't have yet is kept this long: the CLI's first hooks can fire before
 * the launch that started it has recorded the session.
 */
export const UNMATCHED_EVENT_KEEP_MS = 2 * 60_000;
/** A hook event's cut, as the session keeps its message: `truncated` and, when the hook counted it, its whole length (`chars`). */
export const cutOf = (ev) => (ev.messageTruncated ? { truncated: true, ...(Number.isInteger(ev.messageChars) ? { chars: ev.messageChars } : {}) } : {});

/**
 * An earlier message as the session registry keeps it once a newer one came (lib/sessions/session-feed.js): whole up
 * to OLDER_MESSAGE_MAX characters, else its start marked cut with its length (a wake then leaves it out, lib/wake/
 * message.js), so the registry, rewritten on every drain, holds one long message per session at most.
 */
const OLDER_MESSAGE_MAX = 32_000;
export const olderMessage = (m) => (typeof m?.text === "string" && m.text.length > OLDER_MESSAGE_MAX ? { ...m, text: m.text.slice(0, 1000), truncated: true, chars: m.chars ?? m.text.length } : m);

/** A temp file this old was left by a writer that died: deleted. */
const TEMP_STALE_MS = 2 * 60_000;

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
    const message = safeText(raw.message, HOOK_EVENT_MAX_BYTES);
    if (message) out.message = message;
    if (message && raw.messageTruncated === true) {
      out.messageTruncated = true;
      if (Number.isInteger(raw.messageChars) && raw.messageChars > 0) out.messageChars = raw.messageChars;
    }
    if (TURN_OUTCOMES.includes(raw.outcome) && raw.outcome !== "completed") out.outcome = raw.outcome;
  }
  if (raw.event === "approval-requested") {
    const kind = APPROVAL_KINDS.includes(raw.approval?.kind) ? raw.approval.kind : "other";
    const detail = safeText(raw.approval?.detail, HOOK_DETAIL_MAX, { oneLine: true });
    // `input`: an ask for input, not a decision (codex: a question or an elicitation), which `approve` can't answer.
    out.approval = { kind, ...(raw.approval?.input === true ? { input: true } : {}), ...(detail ? { detail } : {}) };
  }
  return out;
}

/** Inbox entries (name, and whether it is a file or a link; a folder is neither), or none when the folder doesn't exist yet. */
function listInbox(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true }).map((d) => ({ name: d.name, usable: d.isFile() || d.isSymbolicLink() }));
  } catch (e) {
    if (e?.code === "ENOENT") return [];
    throw e;
  }
}

/**
 * Write one event to `backend`'s inbox (the `hook` command). `prompt` is turned into its digest, `message` and
 * `approval.detail` are redacted and cut; nothing else from the caller goes into the file.
 * @param {{ backend: string, event: string, sessionId: string, at?: string, prompt?: string, message?: string,
 *   outcome?: string, approval?: { kind?: string, input?: true, detail?: string } }} spec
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
  if (spec.event === "turn-ended") {
    raw.message = spec.message;
    raw.outcome = spec.outcome;
  }
  if (spec.event === "approval-requested") raw.approval = spec.approval ?? {};
  const event = cleanEvent(raw, raw.at);
  const file = { v: 1, ...event };
  // The whole message as it is kept (redacted: what the wake carries), so a cut says how long the message is; one far
  // past the file's cap is counted as it came (it is left out of the wake whatever redaction makes of it).
  const given = typeof spec.message === "string" ? spec.message.trim() : "";
  const whole = !file.message ? 0 : given.length > HOOK_EVENT_MAX_BYTES ? given.length : redactStrict(given).length;
  const markCut = () => {
    if (file.message.length < whole) Object.assign(file, { messageTruncated: true, messageChars: whole });
  };
  if (file.message) markCut();
  let text = JSON.stringify(file);
  // Within the file's cap however the message escapes (JSON makes a control character six bytes).
  while (Buffer.byteLength(text, "utf8") > HOOK_EVENT_MAX_BYTES && file.message) {
    file.message = file.message.slice(0, Math.floor(file.message.length * 0.8)).replace(/[\uD800-\uDBFF]$/, "");
    markCut();
    text = JSON.stringify(file);
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (listInbox(dir).filter((e) => e.usable && EVENT_FILE_RE.test(e.name)).length >= HOOK_INBOX_MAX_FILES) {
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
    // One byte past its size, so a file that grew since is caught (and left unread).
    const buf = Buffer.alloc(st.size + 1);
    let len = 0;
    for (let n; len < buf.length && (n = readSync(fd, buf, len, buf.length - len, null)) > 0; ) len += n;
    if (len > st.size) return null;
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

/** Whether the inbox holds anything to claim (an event, or a claim left behind), without taking any. */
export function hasHookEvents(backend) {
  return listInbox(hookInboxDir(backend)).some((e) => e.usable && (EVENT_FILE_RE.test(e.name) || EVENT_FILE_RE.test(e.name.slice(CLAIM_PREFIX.length))));
}

/**
 * Take over the events waiting in `backend`'s inbox, oldest first (call it with the session registry's lock held,
 * so two watchers apply them in order). Each is renamed to `.claim-<name>` first. A claim found here was left by a
 * watcher that died before it deleted it, applied or not (claims are only made under that lock): taken again, in
 * its place in the order (applying is idempotent, lib/sessions/session-feed.js). Unusable files are deleted. An event for a session
 * `isKnown` doesn't know is put back while younger than UNMATCHED_EVENT_KEEP_MS, then deleted.
 * The caller applies `events` and then calls `commit()` (their files are deleted) or, if applying failed,
 * `release()` (they are put back for the next drain); either takes a list to do it for only those events.
 * @param {string} backend
 * @param {{ isKnown?: (sessionId: string) => boolean, now?: () => number, max?: number }} [opts]
 * @returns {{ events: object[], dropped: number, commit: (events?: object[]) => void, release: (events?: object[]) => void }} each event has
 *   `id`, its file's name
 */
export function claimHookEvents(backend, { isKnown = () => true, now = () => Date.now(), max = HOOK_DRAIN_MAX } = {}) {
  const dir = hookInboxDir(backend);
  const nowMs = now();
  const entries = listInbox(dir).filter((e) => e.usable);
  const candidates = [];
  for (const { name } of entries) {
    if (EVENT_FILE_RE.test(name)) {
      candidates.push({ name, claimed: false });
      continue;
    }
    const claimedName = name.startsWith(CLAIM_PREFIX) ? name.slice(CLAIM_PREFIX.length) : null;
    const claimed = claimedName ? EVENT_FILE_RE.exec(claimedName) : null;
    if (claimed) {
      candidates.push({ name: claimedName, claimed: true });
      continue;
    }
    const temp = TEMP_FILE_RE.exec(name);
    if (temp && nowMs - Number(temp[1]) > TEMP_STALE_MS) removeFile(path.join(dir, name));
  }
  candidates.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const taken = [];
  const putBack = [];
  let dropped = 0;
  for (const { name, claimed } of candidates.slice(0, max)) {
    const file = path.join(dir, name);
    const claim = path.join(dir, `${CLAIM_PREFIX}${name}`);
    if (!claimed) {
      try {
        renameSync(file, claim);
      } catch {
        continue; // another watcher took it, or it is gone
      }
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
  const pick = (events) => (events ? taken.filter((t) => events.some((e) => e.id === t.event.id)) : taken);
  return {
    events: taken.map((t) => t.event),
    dropped,
    commit: (events) => {
      for (const { claim } of pick(events)) removeFile(claim);
    },
    release: (events) => restore(pick(events)),
  };
}
