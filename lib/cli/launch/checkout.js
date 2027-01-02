/** The branch fields of a prepared worktree or a switched project checkout, for the launch output. */
export function checkoutOf({ branch, base, baseSha, headSha, fastForwarded, baseIgnored, baseIgnoredReason, branchedLocally, note, reusedIdle, savedWork }) {
  return {
    branch,
    base,
    baseSha,
    headSha,
    fastForwarded,
    ...(reusedIdle ? { reusedIdle } : {}),
    // What settled threads had left uncommitted in the worktree, saved before it was reverted.
    ...(savedWork ? { savedWork } : {}),
    ...(baseIgnored ? { baseIgnored, baseIgnoredReason } : {}),
    // The repository has no origin remote: nothing was fetched, and the branch was made from local commits.
    ...(branchedLocally ? { branchedLocally, note } : {}),
  };
}
