/**
 * What a bot's Codex thread may do, set on the thread and on every turn the bot starts (a client's own config never
 * reaches the daemon): the `workspace-write` sandbox with no network, and approvals `on-request`, so anything
 * outside it asks the user. Never `danger-full-access` and never approval `never`.
 *
 * No writable roots beyond the worktree. Codex keeps a writable root's `.git` read-only, and for a linked worktree
 * also the git folder its `.git` file points at (`.git/worktrees/<name>`), so a commit asks for approval. Making that
 * folder writable would let the agent rewrite its `commondir` or `config.worktree`, which git trusts the next time it
 * runs there outside the sandbox (an `fsmonitor` or hooks path of the agent's choosing), so it stays protected.
 */

export const APPROVAL_POLICY = "on-request";
export const SANDBOX_MODE = "workspace-write";

/** The `sandboxPolicy` of a turn the bot starts (turn/start; the thread keeps it for later turns). */
export function turnSandboxPolicy() {
  return { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false };
}

/** The per-turn settings: the sandbox above, approvals on request, and the thread's model and effort. */
export function turnSettings({ model, effort } = {}) {
  return {
    approvalPolicy: APPROVAL_POLICY,
    sandboxPolicy: turnSandboxPolicy(),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
  };
}
