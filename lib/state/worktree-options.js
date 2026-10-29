import { botWorktreeOptionsPath } from "../paths.js";
import { readJsonSafe, updateJsonFile } from "../json-store.js";
import { normalizePathNative, pathsEqual } from "../worktree/paths.js";

/**
 * Options a bot worktree keeps across reuse, stored on this machine in ~/.grokbot-dispatcher/<bot>.worktrees.json:
 * `{ "worktrees": { "<path>": { "skipLfs": true, "updatedAt": "…" } } }`.
 */

function optionsFile(botName, deps = {}) {
  return deps.worktreeOptionsFile ?? botWorktreeOptionsPath(botName);
}

export function readWorktreeOptions(botName, deps = {}) {
  const data = readJsonSafe(optionsFile(botName, deps));
  return data && typeof data.worktrees === "object" && data.worktrees ? data.worktrees : {};
}

/** path -> true for worktrees checked out without LFS content. */
export function skipLfsByPath(botName, deps = {}) {
  const out = {};
  for (const [p, opts] of Object.entries(readWorktreeOptions(botName, deps))) {
    if (opts?.skipLfs) out[p] = true;
  }
  return out;
}

export function setWorktreeSkipLfs(botName, wtPath, skipLfs, deps = {}) {
  updateJsonFile(
    optionsFile(botName, deps),
    (data) => {
      if (!data.worktrees || typeof data.worktrees !== "object") data.worktrees = {};
      const all = data.worktrees;
      for (const k of Object.keys(all)) if (pathsEqual(k, wtPath)) delete all[k];
      if (skipLfs) all[normalizePathNative(wtPath)] = { skipLfs: true, updatedAt: new Date().toISOString() };
    },
    { ...deps, empty: () => ({ worktrees: {} }) },
  );
}
