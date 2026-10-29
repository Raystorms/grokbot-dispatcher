import { botThreadLogPath } from "../paths.js";
import { readJsonSafe, updateJsonFile } from "../json-store.js";
import { normalizePathNative } from "../worktree/paths.js";
import { recordBackend } from "../backend/default.js";

/**
 * @typedef {object} BotThreadRecord
 * @property {string} threadId
 * @property {string} backend the backend that runs the thread (lib/backend/); a record written before it was
 *   stored has none and is read as the default backend's (`t3`)
 * @property {string} projectId
 * @property {string} [projectTitle]
 * @property {string} instanceId
 * @property {string} model
 * @property {"local"|"worktree"} [workspace]
 * @property {string} [worktreePath]
 * @property {string} [branch]
 * @property {string} title
 * @property {string} createdAt
 */

/** The bot's thread records, each with its `backend` (the default backend's when the record names none). */
export function readThreadLog(botName, deps = {}) {
  const data = readJsonSafe(deps.threadLogFile ?? botThreadLogPath(botName));
  const threads = Array.isArray(data?.threads) ? data.threads : [];
  return threads.map((rec) => (rec && typeof rec === "object" ? { ...rec, backend: recordBackend(rec) } : rec));
}


function normalizeRecordPaths(record) {
  const out = { ...record };
  if (out.worktreePath) {
    out.worktreePath = normalizePathNative(out.worktreePath);
  }
  return out;
}

/** Locked append: parallel launches/forks by one bot must not drop each other's record. */
export function appendThreadRecord(botName, record, deps = {}) {
  updateJsonFile(
    deps.threadLogFile ?? botThreadLogPath(botName),
    (data) => {
      if (!Array.isArray(data.threads)) data.threads = [];
      data.threads.push(normalizeRecordPaths(record));
    },
    { ...deps, empty: () => ({ threads: [] }) },
  );
}
