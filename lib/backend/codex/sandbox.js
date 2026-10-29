import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";

/**
 * What a bot's Codex thread may do, set on the thread and on every turn the bot starts (a client's own config never
 * reaches the daemon): the `workspace-write` sandbox with no network, and approvals `on-request`, so anything
 * outside it asks the user. Never `danger-full-access` and never approval `never`.
 *
 * Commits from a linked worktree: Codex keeps a writable root's `.git` read-only, and for a linked worktree also the
 * folder its `.git` file points at, so `git commit` fails on `index.lock`. A thread on a linked worktree also gets
 * the parts of the repository's git folder a commit writes as writable roots: the worktree's own git folder
 * (`.git/worktrees/<name>`: index, HEAD, its logs) and the shared `objects`, `refs` and `logs`. The rest of the git
 * folder (`config`, `hooks`, `info`) stays read-only, so the agent can't plant a hook or change the repository's
 * config that would later run outside the sandbox. A main checkout (its git folder is the repository's) gets none:
 * its index is in the protected folder, so a commit there asks for approval.
 */

export const APPROVAL_POLICY = "on-request";
export const SANDBOX_MODE = "workspace-write";

const git = (cwd, args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000, windowsHide: true }).trim();

const real = (p) => {
  try {
    return realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
};

/**
 * The git folders a commit from `worktree` writes, when it is a linked worktree; [] otherwise (a main checkout,
 * not a git checkout, git missing).
 * @param {string} worktree
 * @param {{ git?: (cwd: string, args: string[]) => string }} [deps]
 */
export function gitWritableRoots(worktree, deps = {}) {
  const run = deps.git ?? git;
  let gitDir;
  let commonDir;
  try {
    [gitDir, commonDir] = run(worktree, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"]).split(/\r?\n/);
  } catch {
    return [];
  }
  if (!gitDir || !commonDir) return [];
  gitDir = real(gitDir);
  commonDir = real(commonDir);
  if (gitDir === commonDir) return [];
  const roots = [gitDir, ...["objects", "refs", "logs"].map((d) => path.join(commonDir, d))];
  return roots.filter((p) => (deps.exists ?? existsSync)(p));
}

/** The `sandboxPolicy` of a turn the bot starts in `worktree` (turn/start; the thread keeps it for later turns). */
export function turnSandboxPolicy(worktree, deps = {}) {
  return {
    type: "workspaceWrite",
    writableRoots: worktree ? gitWritableRoots(worktree, deps) : [],
    networkAccess: false,
    excludeTmpdirEnvVar: false,
    excludeSlashTmp: false,
  };
}

/** The per-turn settings: the sandbox above, approvals on request, and the thread's model and effort. */
export function turnSettings({ worktree, model, effort } = {}, deps = {}) {
  return {
    approvalPolicy: APPROVAL_POLICY,
    sandboxPolicy: turnSandboxPolicy(worktree, deps),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
  };
}
