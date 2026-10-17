import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import path from "node:path";
import { botThreadLogPath } from "./paths.js";
import { claimedWorktreePaths } from "./worktree-claims.js";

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

export function readThreadLog(botName) {
  const file = botThreadLogPath(botName);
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

export function appendThreadRecord(botName, record) {
  const threads = readThreadLog(botName);
  threads.push(record);
  writeThreadLog(botName, threads);
}

export function busyWorktreePaths(botName) {
  const paths = readThreadLog(botName)
    .filter((t) => t.worktreePath)
    .map((t) => t.worktreePath);
  for (const p of claimedWorktreePaths(botName)) {
    paths.push(p);
  }
  return new Set(paths);
}
