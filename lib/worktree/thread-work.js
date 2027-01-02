import { existsSync } from "node:fs";
import { redactedError } from "../redact.js";
import { getThread } from "../state/thread-store.js";
import { savedWorkOut, saveWork } from "./saved-work.js";

/** A stop waits this long at most for the save: the work stays in the checkout either way. */
const STOP_SAVE_TIMEOUT_MS = 60_000;

/**
 * Save the unfinished work of a thread's worktree before something ends or replaces the thread. Never throws, as a stop
 * must go through: `{ savedWork }` (as savedWorkOut shows it), `{ warning }` when it couldn't be saved, or `{}` (no
 * worktree of its own here, or nothing unfinished in it).
 */
export async function saveThreadWork(threadId, reason, deps = {}) {
  try {
    const at = getThread(threadId, deps)?.worktreePath;
    if (!at || !existsSync(at)) return {};
    const saved = await (deps.saveWork ?? saveWork)(at, { reason, threadId, timeoutMs: STOP_SAVE_TIMEOUT_MS }, deps);
    return saved ? { savedWork: savedWorkOut(saved) } : {};
  } catch (e) {
    return { warning: `The thread's unfinished work could not be saved to a git ref (it is still in its worktree): ${redactedError(e)}` };
  }
}
