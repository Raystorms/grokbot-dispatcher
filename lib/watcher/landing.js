import { pathsEqual } from "../fs-paths.js";
import { checkLanding } from "../repo/landing-check.js";
import { getThread, listThreads } from "../state/thread-store.js";

/** The branch a thread's work lands on, as its launch noted it; a later thread on that worktree and branch lands there too. */
function baseOf(threadId, worktreePath) {
  const own = getThread(threadId);
  if (own?.base) return own.base;
  return listThreads({ newestFirst: true }).find((r) => r.base && r.branch === own?.branch && r.worktreePath && pathsEqual(r.worktreePath, worktreePath))?.base;
}

/** A thread's finished work against what has landed on its target branch, origin's newest (the watcher core's `checkLanding`). */
export const threadLanding = ({ threadId, worktreePath }) => checkLanding(worktreePath, { into: baseOf(threadId, worktreePath), fetch: true });
