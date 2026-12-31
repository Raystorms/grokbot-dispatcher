/** The branch fields of a prepared worktree or a switched project checkout, for the launch output. */
export function checkoutOf({ branch, base, baseSha, headSha, fastForwarded, baseIgnored, baseIgnoredReason, branchedLocally, note, reusedIdle }) {
  return {
    branch,
    base,
    baseSha,
    headSha,
    fastForwarded,
    ...(reusedIdle ? { reusedIdle } : {}),
    ...(baseIgnored ? { baseIgnored, baseIgnoredReason } : {}),
    // The repository has no origin remote: nothing was fetched, and the branch was made from local commits.
    ...(branchedLocally ? { branchedLocally, note } : {}),
  };
}
