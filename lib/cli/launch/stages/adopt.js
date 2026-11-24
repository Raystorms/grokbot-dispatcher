import { adoptLaunch, launchRunningError } from "../../../state/command-keys.js";
import { withPreparedWorktree } from "../../../worktree/prepared.js";
import { unsureLaunchError } from "../check.js";
import { finish, problem } from "../result.js";

/** A failure before the thread exists frees the key, and names the worktree grokbot-dispatcher prepared, if any. */
function failed({ keyFailed, preparedWorktree }, e) {
  keyFailed(e);
  return problem(preparedWorktree ? withPreparedWorktree(e, preparedWorktree) : e);
}

/**
 * The backend connected, then, last before the thread is made: a launch without a key with the same intent that
 * began, or finished, while this one prepared or connected is adopted (its output replayed), not doubled. A failure
 * here sent nothing.
 */
async function run(ctx) {
  const { bot, worker, key, digest, intent, title, preparedWorktree } = ctx;
  try {
    await worker.connect();
  } catch (e) {
    return failed(ctx, e);
  }
  if (!key) return undefined;
  let late;
  try {
    late = adoptLaunch({ bot, key, digest, intent });
    if (late.waiting) throw launchRunningError(key, late.waiting);
    if (late.unsure) throw unsureLaunchError(bot, key, title, late.unsure);
  } catch (e) {
    return failed(ctx, e);
  }
  if (!late.replay) return undefined;
  return finish({
    ...late.replay,
    replayed: true,
    ...(preparedWorktree ? { unusedWorktree: { worktreePath: preparedWorktree.path, branch: preparedWorktree.branch } } : {}),
  });
}

export const stage = { name: "adopt", run };
