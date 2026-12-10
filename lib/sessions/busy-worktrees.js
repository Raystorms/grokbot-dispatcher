import { claimedWorktreePaths } from "../state/worktree-claims.js";
import { normalizePathNative } from "../fs-paths.js";

/**
 * What a CLI backend's `worktrees.holders` collects (lib/worktree/prepare.js `resolveBusy`): the bot's active worktree
 * claims are in from the start, `hold` adds a worktree some thread may still run in, and `released` says whether a
 * record is the thread this call lets go of (`deps.releaseThreadId`) and not mid-turn. A backend keeps only the choice
 * of which of its sessions hold a worktree.
 * @param {string} botId
 * @param {{ nowMs?: number, releaseThreadId?: string }} [deps] the rest goes to the claims store
 */
export function createBusyWorktrees(botId, deps = {}) {
  const busyPaths = new Set();
  const heldPaths = new Set();
  const pathReasons = new Map();
  for (const p of claimedWorktreePaths(botId, deps.nowMs ?? Date.now(), deps)) {
    const native = normalizePathNative(p);
    busyPaths.add(native);
    pathReasons.set(native, "active 30-minute worktree claim");
  }
  return {
    /** Holds `path`; the first reason given for a path stays unless `replace` (the last one wins then). */
    hold(path, reason, { replace = false } = {}) {
      const native = normalizePathNative(path);
      busyPaths.add(native);
      if (replace || !heldPaths.has(native)) pathReasons.set(native, reason);
      heldPaths.add(native);
    },
    released: (rec) => Boolean(deps.releaseThreadId) && rec.threadId === deps.releaseThreadId && rec.state !== "busy" && rec.state !== "waiting-approval",
    result: () => ({ busyPaths, heldPaths, threadsChecked: true, pathReasons, t3Reachable: true }),
  };
}
