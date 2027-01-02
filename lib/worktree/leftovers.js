import { listThreads } from "../state/thread-store.js";
import { pathsEqual } from "../fs-paths.js";
import { redactedError } from "../redact.js";
import { worktreeRefusal } from "./git-runner.js";
import { savedWorkOut, saveWork } from "./saved-work.js";

/**
 * Save what settled threads left uncommitted in the worktree at `at`, right before it is reverted for another thread
 * (lib/worktree/prepare.js). Refused (`worktree-held`) when not all of it could be saved: then nothing is reverted.
 * @returns {Promise<object | null>} the saved work as commands show it
 */
export async function saveLeftovers(at, deps = {}) {
  const threadId = listThreads({ newestFirst: true }, deps).find((r) => r.worktreePath && pathsEqual(r.worktreePath, at))?.threadId ?? null;
  const refuse = (why) => worktreeRefusal("worktree-held", `What was left uncommitted in ${at} could not be saved to a git ref, so nothing in it was reverted: ${why}`, `Commit or move what is in ${at}, then ask again.`, { worktreePath: at });
  let saved;
  try {
    saved = await (deps.saveWork ?? saveWork)(at, { reason: "reused", threadId }, deps);
  } catch (e) {
    throw refuse(redactedError(e));
  }
  if (saved?.incomplete) throw refuse(saved.incomplete);
  return saved && savedWorkOut(saved);
}
