import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import path from "node:path";
import { botThreadLogPath } from "./paths.js";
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

export function writeThreadLog(botName, threads) {
  const file = botThreadLogPath(botName);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ threads }, null, 2)}\n`, "utf8");
}

function normalizeRecordPaths(record) {
  const out = { ...record };
  if (out.worktreePath) {
    out.worktreePath = normalizePathNative(out.worktreePath);
  }
  return out;
}

export function appendThreadRecord(botName, record) {
  const threads = readThreadLog(botName);
  threads.push(normalizeRecordPaths(record));
  writeThreadLog(botName, threads);
}

