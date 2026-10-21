import { readFileSync, existsSync } from "node:fs";
import { botThreadLogPath } from "./paths.js";
import { updateJsonFile } from "./json-store.js";
import { normalizePathNative } from "./worktree.js";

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
  const file = deps.threadLogFile ?? botThreadLogPath(botName);
  if (!existsSync(file)) return [];
  try {
    const data = JSON.parse(readFileSync(file, "utf8"));
    return Array.isArray(data.threads) ? data.threads : [];
  } catch {
    return [];
  }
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

