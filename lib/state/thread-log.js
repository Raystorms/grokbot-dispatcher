import { botThreadLogPath } from "../paths.js";
import { readJsonSafe, updateJsonFile } from "../json-store.js";
import { normalizePathNative } from "../worktree/paths.js";

/**
 * @typedef {object} BotThreadRecord
 * @property {string} threadId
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

export function readThreadLog(botName, deps = {}) {
  const data = readJsonSafe(deps.threadLogFile ?? botThreadLogPath(botName));
  return Array.isArray(data?.threads) ? data.threads : [];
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
