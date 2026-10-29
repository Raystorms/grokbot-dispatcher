import { botReadStatePath } from "../paths.js";
import { readJsonSafe, updateJsonFile } from "../json-store.js";

export function readReadState(botId, deps = {}) {
  const file = deps.readStateFile ?? botReadStatePath(botId);
  const data = readJsonSafe(file, () => null);
  const obj = (v) => (v && typeof v === "object" ? v : {});
  return { threads: obj(data?.threads), readAt: obj(data?.readAt) };
}

/**
 * After a `read`: store the cursor (when there is one) and when the bot last read the thread. The
 * watcher re-sends a wake the bot has not read since (see lib/watcher/core/delivery.js).
 */
export function saveReadCursor(botId, threadId, cursor, deps = {}) {
  updateJsonFile(
    deps.readStateFile ?? botReadStatePath(botId),
    (data) => {
      if (!data.threads || typeof data.threads !== "object") data.threads = {};
      if (!data.readAt || typeof data.readAt !== "object") data.readAt = {};
      if (cursor) data.threads[threadId] = cursor;
      data.readAt[threadId] = deps.nowIso ?? new Date().toISOString();
    },
    { ...deps, empty: () => ({ threads: {}, readAt: {} }) },
  );
}

/** ISO time `botId` last ran `read` on the thread, or null. */
export function lastReadAt(botId, threadId, deps = {}) {
  return readReadState(botId, deps).readAt[threadId] ?? null;
}
