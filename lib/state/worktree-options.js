import { botWorktreeOptionsPath } from "../paths.js";
import { readJsonSafe, updateJsonFile } from "../json-store.js";
import { normalizePathNative, pathsEqual } from "../worktree/paths.js";

/**
 * Options a bot worktree keeps across reuse, stored on this machine in ~/.grokbot-dispatcher/<bot>.worktrees.json:
 * `{ "worktrees": { "<path>": { "skipLfs": true, "updatedAt": "…" } } }`.
 */

function optionsFile(botId, deps = {}) {
  return deps.worktreeOptionsFile ?? botWorktreeOptionsPath(botId);
}

export function readWorktreeOptions(botId, deps = {}) {
  const data = readJsonSafe(optionsFile(botId, deps));
  return data && typeof data.worktrees === "object" && data.worktrees ? data.worktrees : {};
}

/** path -> true for worktrees checked out without LFS content. */
export function skipLfsByPath(botId, deps = {}) {
  const out = {};
  for (const [p, opts] of Object.entries(readWorktreeOptions(botId, deps))) {
    if (opts?.skipLfs) out[p] = true;
  }
  return out;
}

export function setWorktreeSkipLfs(botId, wtPath, skipLfs, deps = {}) {
  updateJsonFile(
    optionsFile(botId, deps),
    (data) => {
      if (!data.worktrees || typeof data.worktrees !== "object") data.worktrees = {};
      const all = data.worktrees;
      for (const k of Object.keys(all)) if (pathsEqual(k, wtPath)) delete all[k];
      if (skipLfs) all[normalizePathNative(wtPath)] = { skipLfs: true, updatedAt: new Date().toISOString() };
    },
    { ...deps, empty: () => ({ worktrees: {} }) },
  );
}
