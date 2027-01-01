import { claimedWorktreePaths } from "../state/worktree-claims.js";
import { isWorkerActive, listWorkerCheckouts } from "../state/worker-checkouts.js";
import { normalizePathNative } from "../fs-paths.js";

/**
 * What a backend's `worktrees.holders` collects (lib/worktree/prepare.js `resolveBusy`): the bot's active worktree
 * claims and the checkouts workers are using (lib/state/worker-checkouts.js: no backend knows of those) are in from the
 * start, `hold` adds a worktree some thread may still run in, and `released` says whether a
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
  /** Holds `path`; the first reason given for a path stays unless `replace` (the last one wins then). */
  const hold = (path, reason, { replace = false } = {}) => {
    const native = normalizePathNative(path);
    busyPaths.add(native);
    if (replace || !heldPaths.has(native)) pathReasons.set(native, reason);
    heldPaths.add(native);
  };
  for (const c of listWorkerCheckouts(deps)) if (isWorkerActive(c, deps)) hold(c.path, `a worker has it (branch ${c.branch}, since ${c.takenAt})`);
  return {
    hold,
    released: (rec) => Boolean(deps.releaseThreadId) && rec.threadId === deps.releaseThreadId && rec.state !== "busy" && rec.state !== "waiting-approval",
    result: () => ({ busyPaths, heldPaths, threadsChecked: true, pathReasons, t3Reachable: true }),
  };
}
