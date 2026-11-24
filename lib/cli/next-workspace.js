/** What `next` does with the finished thread's workspace when `--branch` or `--pr` asks for another (lib/cli/commands/next.js). */

/** `--pr <n>` as given, without a leading `#` (launch checks it). */
export const prOf = (v) => (v.pr === undefined ? null : String(v.pr).trim().replace(/^#/, ""));

/**
 * Whether the next thread's worktree is prepared by launch from the finished thread's repository (settled first so its
 * worktree is free) rather than taken as it is: a `--branch` other than the finished thread's, or a `--pr` (whose head
 * the worktree is based on; with no `--branch`, launch's own `pr-<n>`, the finished thread's when it worked on that PR).
 */
export function preparesWorktree(v, rec) {
  return Boolean(v.branch && v.branch !== rec.branch) || prOf(v) !== null;
}

/** The `reused` block of a next whose worktree launch prepares (preparesWorktree). */
export function reusedFrom(v, rec) {
  const pr = prOf(v);
  const branch = v.branch ?? (pr !== null ? `pr-${pr}` : null);
  return { from: rec.worktreePath, branch, newBranch: branch !== rec.branch, ...(pr !== null ? { pr: /^\d+$/.test(pr) ? Number(pr) : pr } : {}) };
}
