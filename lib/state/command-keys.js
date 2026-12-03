import { createHash, randomBytes } from "node:crypto";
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
 * - `done`: it went out; `result` is the output to replay;
 * - `linked`: a launch key bound to a launch without a key (`launch`, its id; see below).
 * A command that fails before anything is sent drops its key, so a retry runs again. Keys last KEY_TTL_MS, at most
 * KEYS_MAX (oldest finished ones dropped first: one still pending or unknown goes only when it expires). The `digest`
 * is of what the command would send, attachments by path and content: the same key with other content is refused,
 * never replayed. A finished key is never changed again: a later attempt that fails can't drop or overwrite it.
 *
 * A `launch` without a key is kept too, for LAUNCH_ADOPT_MS, under `<bot>|~launch:<id>` (a name no key can have) with
 * `anon: true` and its `intent` (launchIntent: the title as given, the prompt and the attachments). A bot whose first
 * launch had no key and whose output was lost retries with one: a new key whose launch has the same intent as one of
 * those adopts it (claimKey, adoptLaunch) instead of making a second thread: the key is `linked` to that launch for
 * good, so its result is replayed (and kept under the key), a launch still running makes the retry wait
 * (`command-key-running`), and one that stopped part way (or is no longer kept) makes it look first (`unsure`). A
 * launch without a key is never refused for one: two of them still make two threads. At most LAUNCHES_MAX of them
 * are kept, apart from the keys' cap.
 */

export const KEY_TTL_MS = 7 * 24 * 60 * 60_000;
export const KEYS_MAX = 500;
/** A key `pending` this long is no longer taken for one still running: its outcome is unknown. */
export const KEY_PENDING_MS = 15 * 60_000;
/** How long a launch without --key can be adopted by a retry with one (and is kept). */
export const LAUNCH_ADOPT_MS = 60 * 60_000;
const ANON_PREFIX = "~launch:";
const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;

/** `raw` as a key (1-100 letters, digits, `.`, `_`, `:` or `-`, starting with a letter or digit); throws otherwise. */
export function parseCommandKey(raw) {
  const s = String(raw ?? "").trim();
  if (!KEY_RE.test(s)) throw new Error(`Invalid --key "${raw}" (1-100 letters, digits, ".", "_", ":" or "-")`);
  return s;
}

/** The digest of what a command would send (its parts, in order). */
export const commandDigest = (...parts) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

/**
 * Attachments (inspectAttachmentPaths' specs) for a digest: each file's path (a downloaded file's address, not its
 * temporary path, which differs every run) and a hash of its content.
 */
export const attachmentsDigest = (attachments) =>
  attachments.map((a) => [a.source ?? a.path, createHash("sha256").update(readFileSync(a.path)).digest("hex")]);

const idOf = (bot, key) => `${String(bot).toLowerCase()}|${key}`;

/** What identifies a launch retried with a new key: its title, prompt, attachments and Fast request. */
export const launchIntent = (title, prompt, attachments, fast) => commandDigest("launch-intent", String(title).trim(), prompt, attachments, ...(fast ? ["fast"] : []));
const emptyFile = () => ({ version: 1, keys: {} });

function coded(message, code, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

/** At most this many launches without a key are kept (apart from KEYS_MAX: they never push a key's result out). */
export const LAUNCHES_MAX = 200;

/** Drop expired keys, and the oldest past KEYS_MAX (launches without a key: past LAUNCHES_MAX). */
function prune(data, nowMs) {
  const keys = data.keys && typeof data.keys === "object" ? data.keys : {};
  // First, every linked key takes what its launch has to give, so dropping that launch below loses nothing.
  for (const [id, e] of Object.entries(keys)) if (e?.state === "linked") settleLinked(keys, id);
  const live = Object.entries(keys).filter(([, e]) => nowMs - Date.parse(e?.at ?? "") < (e?.anon ? LAUNCH_ADOPT_MS : KEY_TTL_MS));
  live.sort((a, b) => Date.parse(a[1].at) - Date.parse(b[1].at));
  // Past the cap, the oldest finished keys go first: an attempt still pending must find its entry to finish it.
  const over = {
    key: live.filter(([, e]) => !e.anon).length - KEYS_MAX,
    anon: live.filter(([, e]) => e.anon).length - LAUNCHES_MAX,
  };
  // Never one pending, unknown or linked: those go only when they expire (a pile of them can take the file past the cap).
  const dropped = ([, e]) => {
    const kind = e.anon ? "anon" : "key";
    return over[kind] > 0 && e.state === "done" && over[kind]-- > 0;
  };
  data.keys = Object.fromEntries(live.filter((entry) => !dropped(entry)));
  data.version = 1;
}

/** Whether a pending entry is still being run: claimed lately by a process that is still there. */
function stillRunning(entry, now, deps) {
  const alive = deps.isAlive ?? isPidAlive;
  return entry.state === "pending" && now - Date.parse(entry.at) < KEY_PENDING_MS && (!Number.isInteger(entry.pid) || alive(entry.pid));
}

/**
 * The launch without a key by `bot` with `intent` that a retry with a key may be, as `[id, entry]`: the one still
 * running if any, else the latest. Null when there is none.
 */
function launchLike(data, bot, intent, now, deps) {
  const prefix = idOf(bot, ANON_PREFIX);
  const like = Object.entries(data.keys)
    .filter(([id, e]) => id.startsWith(prefix) && e?.anon && e.intent === intent && now - Date.parse(e.at) < LAUNCH_ADOPT_MS)
    .sort((a, b) => Date.parse(b[1].at) - Date.parse(a[1].at));
  return like.find(([, e]) => stillRunning(e, now, deps)) ?? like[0] ?? null;
}

/**
 * Where a key `linked` to a launch without a key stands (`entry.launch`, its id): that launch's result, which becomes
 * the key's (`{ replay }`); `{ waiting }` while it runs; `{ unsure }` once it stopped part way or is no longer kept. The
 * key stays bound to that launch: it never adopts another, nor is it claimed afresh.
 */
function resolveLinked(data, id, now, deps) {
  settleLinked(data.keys, id);
  const entry = data.keys[id];
  if (entry.state === "done") return { replay: entry.result };
  const launch = data.keys[entry.launch];
  const seen = { ...entry, anon: true, at: entry.launchAt };
  return launch && stillRunning(launch, now, deps) ? { waiting: seen } : { unsure: seen };
}

/**
 * The linked key `id` takes what its launch has to give: its result (the key becomes `done`), else the thread it noted,
 * which outlives the launch's own entry.
 */
function settleLinked(keys, id) {
  const entry = keys[id];
  const launch = keys[entry.launch];
  if (launch?.state === "done") {
    keys[id] = { command: entry.command, digest: entry.digest, at: entry.at, state: "done", result: launch.result, adopted: launch.at };
  } else if (launch?.threadId && entry.threadId !== launch.threadId) {
    entry.threadId = launch.threadId;
  }
}

/** A launch with the new `key` takes `like` (`[id, entry]`, a launch without a key with the same intent) for its own. */
function adopt(data, { bot, key, command, digest }, [launchId, launch], now, deps) {
  const id = idOf(bot, key);
  data.keys[id] = { command, digest, at: new Date(now).toISOString(), state: "linked", launch: launchId, launchAt: launch.at };
  return resolveLinked(data, id, now, deps);
}

/** The error of a launch retry whose key waits on a launch without a key that is still running. */
export function launchRunningError(key, entry) {
  return coded(
    `--key "${key}": a launch of the same title and prompt without a key is still running (since ${entry.at}); wait for it, then retry with the same key`,
    "command-key-running",
  );
}

/**
 * Read-only check of `key` for `--dry-run`: runs the same replay/conflict/waiting/unsure decision as `claimKey`
 * (including matching an adoptable keyless launch with the same `intent`) without acquiring a lock, adopting, or
 * writing `command-keys.json`. Returns `{ available: true }`, `{ replay }`, `{ waiting }`, or `{ unsure }`.
 * Throws `command-key-reused` or `command-key-running` just like `claimKey`.
 */
export function inspectKey({ bot, key, command, digest, intent }, deps = {}) {
  const now = deps.now ? deps.now() : Date.now();
  const raw = readJsonSafe(deps.file ?? commandKeysPath());
  const data = raw && typeof raw === "object" ? structuredClone(raw) : emptyFile();
  if (!data.keys || typeof data.keys !== "object") data.keys = {};
  prune(data, now);
  const id = idOf(bot, key);
  const found = data.keys[id];
  if (found) {
    if (found.command !== command) {
      throw coded(`--key "${key}" was used for another command (${found.command}): use a new key`, "command-key-reused");
    }
    if (digest == null) {
      return { unverified: true, existingState: found.state };
    }
    if (found.digest !== digest) {
      throw coded(`--key "${key}" was used for another message: use a new key`, "command-key-reused");
    }
    if (found.state === "done") return { replay: found.result };
    if (found.state === "linked") return resolveLinked(data, id, now, deps);
    if (stillRunning(found, now, deps)) {
      throw coded(`--key "${key}" is already running (since ${found.at}): wait for it to finish before retrying`, "command-key-running");
    }
    return { unsure: found };
  }
  if (intent) {
    const like = launchLike(data, bot, intent, now, deps);
    if (like) {
      const [, launch] = like;
      if (launch.state === "done") return { replay: launch.result, wouldAdopt: true };
      const seen = { ...launch, anon: true, at: launch.at };
      return stillRunning(launch, now, deps) ? { waiting: seen, wouldAdopt: true } : { unsure: seen, wouldAdopt: true };
    }
  }
  return { available: true };
}

/**
 * Claim `key` for `command` with `digest`, under the file lock. Returns `{ claimed: true }` (run the command, then
 * finishKey or dropKey), `{ replay: result }` (it went out before: print that), or `{ unsure: entry }` (an attempt went
 * out, or may have, without a result: the caller checks, see the commands). Throws code `command-key-reused` for the
 * same key with another command or content, and `command-key-running` while the first attempt still runs. A `launch`
 * passes its `intent` (launchIntent): a new key first looks for a launch without a key it may be the retry of, and is
 * bound to it for good (adopt): `{ replay }`, `{ waiting: entry }` while it runs (the caller throws
 * launchRunningError), or `{ unsure }`.
 */
export function claimKey({ bot, key, command, digest, intent }, deps = {}) {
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
        if (found.state === "linked") return resolveLinked(data, id, now, deps);
        // Still running: claimed lately by a process that is still there (a killed CLI's retry looks at once).
        if (stillRunning(found, now, deps)) {
          throw coded(`--key "${key}": the first attempt is still running; wait for it, then retry with the same key`, "command-key-running");
        }
        return { unsure: { ...found } };
      }
      const like = intent ? launchLike(data, bot, intent, now, deps) : null;
      if (like) return adopt(data, { bot, key, command, digest }, like, now, deps);
      data.keys[id] = { command, digest, at: new Date(now).toISOString(), state: "pending", pid: deps.pid ?? process.pid };
      return { claimed: true };
    },
    { empty: emptyFile },
  );
}

/**
 * Just before a launch with `key` (claimed) makes its thread: a launch without a key with the same `intent` that began
 * since the claim, or finished while this one prepared its worktree, is adopted as in claimKey (`{ replay }`,
 * `{ waiting }`, `{ unsure }`); `{}` when there is none and this launch goes ahead.
 */
export function adoptLaunch({ bot, key, digest, intent }, deps = {}) {
  const now = deps.now ? deps.now() : Date.now();
  return updateJsonFile(
    deps.file ?? commandKeysPath(),
    (data) => {
      data.keys ??= {};
      const like = launchLike(data, bot, intent, now, deps);
      return like ? adopt(data, { bot, key, command: "launch", digest }, like, now, deps) : {};
    },
    { empty: emptyFile },
  );
}

/**
 * A launch without a key: kept as pending under a name of its own (returned; pass it as the key to noteKey, finishKey
 * and failKey), so a retry with a key can adopt it.
 */
export function recordLaunch({ bot, intent }, deps = {}) {
  const now = deps.now ? deps.now() : Date.now();
  const pid = deps.pid ?? process.pid;
  const name = `${ANON_PREFIX}${pid}.${now}.${randomBytes(4).toString("hex")}`;
  updateJsonFile(
    deps.file ?? commandKeysPath(),
    (data) => {
      prune(data, now);
      data.keys[idOf(bot, name)] = { command: "launch", anon: true, intent, at: new Date(now).toISOString(), state: "pending", pid };
    },
    { empty: emptyFile },
  );
  return name;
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

// A finished key is final: only a pending attempt (or, for finishKey, one whose outcome a retry has just found) changes.
const unfinished = (e) => e && e.state !== "done";
/** Note what the pending attempt is about (`messageId` before a send goes out, a launch's `threadId` once it is made), so a retry can look. */
export const noteKey = (bot, key, fields, deps = {}) => update(bot, key, (e) => (unfinished(e) ? { ...e, ...fields } : e), deps);
/** The attempt went out: `result` is replayed to a retry with the same key. */
export const finishKey = (bot, key, result, deps = {}) => update(bot, key, (e) => (unfinished(e) ? { ...e, state: "done", result } : e), deps);
/** It failed after the request went out (`outcomeUnknown`): a retry must look before sending again. */
export const markKeyUnknown = (bot, key, deps = {}) => update(bot, key, (e) => (e?.state === "pending" ? { ...e, state: "unknown" } : e), deps);
/** It failed before anything went out: the key is free again (only while pending: a result or an unknown outcome stays). */
export const dropKey = (bot, key, deps = {}) => update(bot, key, (e) => (e?.state === "pending" ? null : e), deps);
/** The command failed with `err`: unknown when the request went out (`outcomeUnknown`), else the key is freed. */
export const failKey = (bot, key, err, deps = {}) => (err?.outcomeUnknown ? markKeyUnknown : dropKey)(bot, key, deps);

/** The error a retry gets when the first attempt's outcome can't be told: what to look at before sending again. */
export function unfinishedKeyError(key, hint) {
  return coded(`--key "${key}": the first attempt may have gone out, but its outcome is unknown. ${hint}`, "command-key-unfinished");
}

/** Read an entry without writing. With `forClaim`, use the same pruning as a claim. */
export function readKey(bot, key, deps = {}) {
  const data = readJsonSafe(deps.file ?? commandKeysPath());
  if (!data || typeof data !== "object") return null;
  if (deps.forClaim) prune(data, deps.now?.() ?? Date.now());
  return data.keys?.[idOf(bot, key)] ?? null;
}
