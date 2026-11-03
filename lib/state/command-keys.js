import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { commandKeysPath } from "../paths.js";
import { readJsonSafe, updateJsonFile } from "../json-store.js";
import { isPidAlive } from "../process-util.js";

/**
 * Idempotency keys for `send` and `launch` (`--key <id>`): a bot that retries a command whose reply it lost (a timeout,
 * a dropped connection) passes the same key, and gets the first attempt's output back (`replayed: true`) instead of a
 * second message or a second thread. One file in the data folder (`command-keys.json`, lib/paths.js), every bot's
 * keys, each `{ command, digest, at, state, pid?, messageId?, threadId?, result? }` under `<bot id, lower case>|<key>`:
 * - `pending`: claimed by process `pid`, the command running (or it stopped before its outcome was known: its
 *   process is gone, or it has been pending KEY_PENDING_MS);
 * - `unknown`: it failed after the request went out (`outcomeUnknown`), so the message or thread may exist;
 * - `done`: it went out; `result` is the output to replay.
 * A command that fails before anything is sent drops its key, so a retry runs again. Keys last KEY_TTL_MS, at most
 * KEYS_MAX (oldest finished ones dropped first: one still pending or unknown goes only when it expires). The `digest`
 * is of what the command would send, attachments by path and content: the same key with other content is refused,
 * never replayed.
 */

export const KEY_TTL_MS = 7 * 24 * 60 * 60_000;
export const KEYS_MAX = 500;
/** A key `pending` this long is no longer taken for one still running: its outcome is unknown. */
export const KEY_PENDING_MS = 15 * 60_000;
const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;

/** `raw` as a key (1-100 letters, digits, `.`, `_`, `:` or `-`, starting with a letter or digit); throws otherwise. */
export function parseCommandKey(raw) {
  const s = String(raw ?? "").trim();
  if (!KEY_RE.test(s)) throw new Error(`Invalid --key "${raw}" (1-100 letters, digits, ".", "_", ":" or "-")`);
  return s;
}

/** The digest of what a command would send (its parts, in order). */
export const commandDigest = (...parts) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

/** Attachments (inspectAttachmentPaths' specs) for a digest: each file's path and a hash of its content. */
export const attachmentsDigest = (attachments) =>
  attachments.map((a) => [a.path, createHash("sha256").update(readFileSync(a.path)).digest("hex")]);

const idOf = (bot, key) => `${String(bot).toLowerCase()}|${key}`;
const emptyFile = () => ({ version: 1, keys: {} });

function coded(message, code, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

/** Drop expired keys, and the oldest past KEYS_MAX. */
function prune(data, nowMs) {
  const keys = data.keys && typeof data.keys === "object" ? data.keys : {};
  const live = Object.entries(keys).filter(([, e]) => nowMs - Date.parse(e?.at ?? "") < KEY_TTL_MS);
  live.sort((a, b) => Date.parse(a[1].at) - Date.parse(b[1].at));
  // Past the cap, the oldest finished keys go first: an attempt still pending must find its entry to finish it.
  let over = live.length - KEYS_MAX;
  // Never one pending or unknown: those go only when they expire (a pile of them can take the file past the cap).
  data.keys = Object.fromEntries(live.filter(([, e]) => !(over > 0 && e.state === "done" && over--)));
  data.version = 1;
}

/**
 * Claim `key` for `command` with `digest`, under the file lock. Returns `{ claimed: true }` (run the command, then
 * finishKey or dropKey), `{ replay: result }` (it went out before: print that), or `{ unsure: entry }` (an attempt went
 * out, or may have, without a result: the caller checks, see the commands). Throws code `command-key-reused` for the
 * same key with another command or content, and `command-key-running` while the first attempt still runs.
 */
export function claimKey({ bot, key, command, digest }, deps = {}) {
  const now = deps.now ? deps.now() : Date.now();
  return updateJsonFile(
    deps.file ?? commandKeysPath(),
    (data) => {
      prune(data, now);
      const id = idOf(bot, key);
      const found = data.keys[id];
      if (found) {
        if (found.command !== command || found.digest !== digest) {
          throw coded(`--key "${key}" was used for another ${found.command === command ? "message" : `command (${found.command})`}: use a new key`, "command-key-reused");
        }
        if (found.state === "done") return { replay: found.result };
        // Still running: claimed lately by a process that is still there (a killed CLI's retry looks at once).
        const alive = deps.isAlive ?? isPidAlive;
        if (found.state === "pending" && now - Date.parse(found.at) < KEY_PENDING_MS && (!Number.isInteger(found.pid) || alive(found.pid))) {
          throw coded(`--key "${key}": the first attempt is still running; wait for it, then retry with the same key`, "command-key-running");
        }
        return { unsure: { ...found } };
      }
      data.keys[id] = { command, digest, at: new Date(now).toISOString(), state: "pending", pid: deps.pid ?? process.pid };
      return { claimed: true };
    },
    { empty: emptyFile },
  );
}

function update(bot, key, fn, deps) {
  updateJsonFile(
    deps.file ?? commandKeysPath(),
    (data) => {
      data.keys ??= {};
      const id = idOf(bot, key);
      const next = fn(data.keys[id] ?? null);
      if (next === null) delete data.keys[id];
      else data.keys[id] = next;
    },
    { empty: emptyFile },
  );
}

/** Note what the pending attempt is about (`messageId` before a send goes out, a launch's `threadId` once it is made), so a retry can look. */
export const noteKey = (bot, key, fields, deps = {}) => update(bot, key, (e) => (e ? { ...e, ...fields } : e), deps);
/** The attempt went out: `result` is replayed to a retry with the same key. */
export const finishKey = (bot, key, result, deps = {}) => update(bot, key, (e) => (e ? { ...e, state: "done", result } : e), deps);
/** It failed after the request went out (`outcomeUnknown`): a retry must look before sending again. */
export const markKeyUnknown = (bot, key, deps = {}) => update(bot, key, (e) => (e ? { ...e, state: "unknown" } : e), deps);
/** It failed before anything went out: the key is free again. */
export const dropKey = (bot, key, deps = {}) => update(bot, key, () => null, deps);
/** The command failed with `err`: unknown when the request went out (`outcomeUnknown`), else the key is freed. */
export const failKey = (bot, key, err, deps = {}) => (err?.outcomeUnknown ? markKeyUnknown : dropKey)(bot, key, deps);

/** The error a retry gets when the first attempt's outcome can't be told: what to look at before sending again. */
export function unfinishedKeyError(key, hint) {
  return coded(`--key "${key}": the first attempt may have gone out, but its outcome is unknown. ${hint}`, "command-key-unfinished");
}

/** Read-only, for tests and `store`-style looks: the entry for `bot` and `key`, or null. */
export function readKey(bot, key, deps = {}) {
  const data = readJsonSafe(deps.file ?? commandKeysPath(), emptyFile);
  return data?.keys?.[idOf(bot, key)] ?? null;
}
