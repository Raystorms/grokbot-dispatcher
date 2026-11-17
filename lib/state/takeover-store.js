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
 * The file outlives the watcher, so a pause survives a restart. A thread the watcher moves to Settled loses its entry (clearTakeovers).
 */

/**
 * A thread T3 shows snoozed (the `snooze` command, or T3's app): never in the file. The watcher adds it to the
 * takeovers of a pass (lib/watcher/core/evaluate.js), so a snoozed thread's wakes are held exactly as a taken-over
 * one's are, and taking the snooze off resumes from the thread's state then, replaying nothing.
 */
export const SNOOZED_STATE = "snoozed";

export const HELD_STATES = new Set(["paused", "taken-over", SNOOZED_STATE]);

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

/**
 * Drop the entries of `threadIds` (whatever their state), under the file's lock: a thread that settles is done, so
 * nothing of a takeover outlives it (the watcher moving a thread to Settled, the store's `settled-takeovers`
 * migration). Nothing is written when none of them has an entry; `before(file)` runs (the lock held)
 * just before a write (the migration's backup).
 * @returns {string[]} the ids whose entry was dropped
 */
export function clearTakeovers(threadIds, deps = {}, { before } = {}) {
  const ids = [...new Set((Array.isArray(threadIds) ? threadIds : []).filter((id) => typeof id === "string" && id))];
  if (!ids.length) return [];
  const file = deps.takeoverFile ?? takeoverStatePath();
  return withFileLock(
    file,
    () => {
      const data = readJsonForUpdate(file, () => ({ threads: {} }));
      if (!data.threads || typeof data.threads !== "object") return [];
      const dropped = ids.filter((id) => Object.hasOwn(data.threads, id));
      if (!dropped.length) return [];
      before?.(file);
      for (const id of dropped) delete data.threads[id];
      writeJsonAtomic(file, data, { pretty: true });
      return dropped;
    },
    deps,
  );
}

export function takeoverState(threadId, deps = {}) {
  return readTakeovers(deps).threads[threadId] ?? null;
}
