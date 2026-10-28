/** A launch error after grokbot-dispatcher prepared a worktree: what to retry with. */

/**
 * A command-line argument, single-quoted when it has spaces or other shell characters. Single
 * quotes keep `$`, backticks and commas (an argument separator) literal in PowerShell (and POSIX
 * shells); an embedded single quote is doubled, as PowerShell (grokbot-dispatcher.ps1) expects.
 */
export function shellArg(value) {
  const s = String(value);
  // PowerShell also takes the curly quotes ‘ ’ ‚ ‛ as single quotes; each is escaped by doubling.
  return /^[\w%+=:./\\-]+$/.test(s) ? s : `'${s.replace(/['‘’‚‛]/g, "$&$&")}'`;
}

/**
 * Annotate a launch error that happened after grokbot-dispatcher prepared a worktree: the worktree and its
 * branch are kept, so the error names them and the exact flags that launch into it. When the
 * launch request reached T3 but its answer was lost (`outcomeUnknown`) and no new thread showed
 * up on the worktree, T3 may still create it, so the message says to look before retrying.
 * Returns the same error, with `preparedWorktree` for the JSON output.
 */
export function withPreparedWorktree(error, { path: wtPath, branch }) {
  const err = error instanceof Error ? error : new Error(String(error));
  const retry = `--worktree --worktree-path ${shellArg(wtPath)} --branch ${shellArg(branch)}`;
  err.preparedWorktree = {
    worktreePath: wtPath,
    branch,
    retry,
    ...(err.outcomeUnknown ? { launchOutcomeUnknown: true } : {}),
  };
  const kept = `grokbot-dispatcher had prepared worktree ${wtPath} on branch ${branch} and kept it`;
  err.message = err.outcomeUnknown
    ? `${err.message}. The launch reached T3 but its answer was lost, and grokbot-dispatcher could not find a new thread on that worktree in T3; T3 may still have created one, so look for it in T3 before retrying. ${kept}; if there is no thread, launch into it with: ${retry}`
    : `${err.message}. ${kept}; to launch into it, retry with: ${retry}`;
  return err;
}
