import { takeoverStatePath } from "../paths.js";
import { readJsonForUpdate, readJsonSafe, withFileLock, writeJsonAtomic } from "../json-store.js";

/**
 * Takeover: the user typing in a bot's thread themselves.
 *
 * ~/.grokbot-dispatcher/takeover.json: `{ "threads": { "<threadId>": { bot, state, ... } } }` where state is
 * - "paused": the watcher saw the user step in, woke the bot once (`notified`), and holds that
 *   bot's notifications for the thread until it is handed back;
 * - "taken-over": the bot confirmed the user has the thread; still held;
 * - "handed-back": the bot gave it back; the watcher resyncs to the thread's current state (nothing
 *   that happened meanwhile is replayed) and removes the entry.
 * The file outlives the watcher, so a pause survives a restart.
 */

export const HELD_STATES = new Set(["paused", "taken-over"]);

export function readTakeovers(deps = {}) {
  const data = readJsonSafe(deps.takeoverFile ?? takeoverStatePath());
  return { threads: data && typeof data.threads === "object" && data.threads ? data.threads : {} };
}

/**
 * Read-modify-write one thread's entry; `fn(prev)` returns the new entry, or null to remove it.
 * The watcher and the CLI both write takeover.json, so this holds the file's lock.
 */
export function updateTakeover(threadId, fn, deps = {}) {
  const file = deps.takeoverFile ?? takeoverStatePath();
  return withFileLock(
    file,
    () => {
      // Strict: unreadable pause records are reported, not silently dropped by a rewrite.
      const data = readJsonForUpdate(file, () => ({ threads: {} }));
      if (!data.threads || typeof data.threads !== "object") data.threads = {};
      const before = JSON.stringify(data);
      const next = fn(data.threads[threadId] ?? null);
      if (next) data.threads[threadId] = next;
      else delete data.threads[threadId];
      if (JSON.stringify(data) !== before) writeJsonAtomic(file, data, { pretty: true });
      return next;
    },
    deps,
  );
}

export function takeoverState(threadId, deps = {}) {
  return readTakeovers(deps).threads[threadId] ?? null;
}
