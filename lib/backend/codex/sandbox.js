/**
 * What a bot's Codex thread may do, set on the thread and on every turn the bot starts (a client's own config never
 * reaches the daemon). It follows the thread's runtime mode (`--runtime`, full access unless the bot narrows it):
 *
 * - `full-access`: the `danger-full-access` sandbox and approval `never`, so nothing asks.
 * - any narrower mode: the `workspace-write` sandbox with no network, and approvals `on-request`, so anything outside
 *   it asks the user. No writable roots beyond the worktree. Codex keeps a writable root's `.git` read-only, and for a
 *   linked worktree also the git folder its `.git` file points at (`.git/worktrees/<name>`), so a commit asks for
 *   approval. Making that folder writable would let the agent rewrite its `commondir` or `config.worktree`, which git
 *   trusts the next time it runs there outside the sandbox (an `fsmonitor` or hooks path of the agent's choosing), so
 *   it stays protected.
 *
 * A thread recorded before the runtime mode was kept (no `runtimeMode`) keeps the narrow settings it was started with.
 */

const FULL_ACCESS = "full-access";

/** The thread-level `approvalPolicy` and `sandbox` of thread/start for a runtime mode. */
export function threadSandbox(runtimeMode) {
  return runtimeMode === FULL_ACCESS
    ? { approvalPolicy: "never", sandbox: "danger-full-access" }
    : { approvalPolicy: "on-request", sandbox: "workspace-write" };
}

/** The `sandboxPolicy` of a turn the bot starts (turn/start; the thread keeps it for later turns). */
export function turnSandboxPolicy(runtimeMode) {
  if (runtimeMode === FULL_ACCESS) return { type: "dangerFullAccess" };
  return { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false };
}

/** The per-turn settings: the sandbox and approvals of the thread's runtime mode, and its model and effort. */
export function turnSettings({ model, effort, runtimeMode } = {}) {
  return {
    approvalPolicy: threadSandbox(runtimeMode).approvalPolicy,
    sandboxPolicy: turnSandboxPolicy(runtimeMode),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
  };
}
