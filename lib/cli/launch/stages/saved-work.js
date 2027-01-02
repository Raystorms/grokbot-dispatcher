import { existsSync } from "node:fs";
import { openSavedWork, savedWorkOut } from "../../../worktree/saved-work.js";

/**
 * Unfinished work an earlier thread on this task left (stopped, paused, its worktree given on), when the worktree doesn't
 * have it: the same task is the same branch, or for `next` the thread it follows. Its patch: `savedWork`, for the prompt
 * and the output. Nothing is brought in here: the thread decides, as the work may be half done.
 */
async function run({ worktreeInfo, next }) {
  if (!worktreeInfo?.path || !existsSync(worktreeInfo.path)) return null;
  // A look that fails must not fail the launch: `worktree --saved` still lists it.
  const saved = await openSavedWork(worktreeInfo.path, { branch: worktreeInfo.branch, threadId: next?.threadId, onto: worktreeInfo.base }).catch(() => null);
  return saved ? { savedWork: savedWorkOut(saved) } : null;
}

export const stage = { name: "saved-work", run };
