import { withReviewLoop } from "../../../usage/review.js";
import { withPreparedWorktree } from "../../../worktree/prepared.js";
import { problem } from "../result.js";

/** The thread made with its first turn (`turns.launch`). Its patch: `launched`, what the backend answered. */
async function run(ctx) {
  const { worker, project, title, modelSelection, parsed, parentThreadId, values, flags, worktreeInfo, reviewer, attachments, cleanup, preparedWorktree, keyFailed } = ctx;
  const { runtimeMode, promptText } = parsed;
  try {
    const launched = await worker.turns.launch({
      project,
      title,
      modelSelection,
      runtimeMode,
      ...(parentThreadId ? { parentThreadId } : {}),
      workspace: flags.worktree
        ? { type: "worktree", path: worktreeInfo?.path, branch: worktreeInfo?.branch }
        : { type: "local", ...(values.branch ? { branch: values.branch, base: values.base } : {}) },
      prompt: reviewer ? withReviewLoop(promptText) : promptText,
      attachments,
      ...(flags["remote-control"] ? { remoteControl: true } : {}),
      // A launch whose answer is lost may still have made the thread on the worktree grokbot-dispatcher prepared.
      ...(preparedWorktree ? { recoverOnWorktree: preparedWorktree.path } : {}),
    });
    return { launched };
  } catch (e) {
    keyFailed(e);
    return problem(preparedWorktree ? withPreparedWorktree(e, preparedWorktree) : e);
  } finally {
    // Uploaded (or refused): the downloaded copies are not needed for the rest of the launch, which may wait for a turn.
    cleanup();
  }
}

export const stage = { name: "thread", run };
