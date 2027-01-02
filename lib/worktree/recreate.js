import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { redactSecrets } from "../redact.js";
import { parseWorktreeList, resolveCommit, runGit, SKIP_LFS_ENV, worktreeRefusal } from "./git-runner.js";
import { addWorktree } from "./add-worktree.js";
import { repoBasename } from "./paths.js";
import { normalizePathNative, pathsEqual } from "../fs-paths.js";

/**
 * A thread's worktree whose folder is gone (a cleanup removed it) made again at the same path, on the same branch:
 * from the local branch when it is there, else from `origin/<branch>` (fetched first). Nothing is ever deleted, reset
 * or cleaned: the only change is `git worktree add` at a path that doesn't exist (with `-f` when git still has the
 * missing folder registered, which only replaces that stale registration). Used by `send`, `next` and `launch
 * --worktree-path`, and by the `worktree` command for a branch whose own worktree folder is gone.
 */

const isDir = (p) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** Whether `dir` is a git checkout (its main one or a worktree). */
function isGitCheckout(dir, deps) {
  if (!dir || !isDir(dir)) return false;
  try {
    runGit(["rev-parse", "--git-dir"], dir, deps);
    return true;
  } catch {
    return false;
  }
}

/**
 * The repositories a missing worktree may belong to, most likely first: the checkout a bot worktree is named after
 * (`<repo>-wt-<bot>-<n>` next to `<repo>`: the longest such `<repo>` that is a checkout, as a bot's tag never holds a
 * `-wt-`, and never a shorter one, so a worktree of `app-wt-tools` is never made from `app`), then `candidates` (a project's folder), each only when it
 * is a git checkout.
 */
export function repoCandidates(worktreePath, candidates = [], deps = {}) {
  const dir = normalizePathNative(worktreePath);
  const parent = path.dirname(dir);
  const name = repoBasename(dir);
  const out = [];
  // Only the nearest checkout the name points at: a shorter split (`app` for `app-wt-tools-…`) is another repository.
  for (let i = name.lastIndexOf("-wt-"); i > 0; i = name.lastIndexOf("-wt-", i - 1)) {
    const c = path.join(parent, name.slice(0, i));
    if (isGitCheckout(c, deps)) {
      out.push(c);
      break;
    }
  }
  for (const c of candidates.filter(Boolean)) if (!out.some((s) => pathsEqual(s, c)) && isGitCheckout(c, deps)) out.push(c);
  return out;
}

/** The checkout's worktrees as git lists them (missing folders included). */
const listWorktrees = (repo, deps = {}) => parseWorktreeList(runGit(["worktree", "list", "--porcelain"], repo, deps));

/**
 * Make the worktree at `worktreePath` again on `branch`, in `repo` (else the first of repoCandidates that has the path
 * registered or the branch). Returns null when the folder is there (nothing to do), else `{ path, branch, from:
 * "local" | "origin", headSha, repoPath }`. Refusals (code): `worktree-missing` (no branch recorded, or no repository
 * found), `worktree-branch-checked-out` (the branch is checked out in another worktree that exists), `worktree-branch-gone`
 * (the branch is neither local nor on origin).
 * `onlyRegistered`: make it only when git still has it registered (a path nothing vouches for, such as a typo, is left
 * alone: null).
 * `dryRun`: run every check without fetching or calling `git worktree add`; returns what would be recreated.
 * `skipLfs`: check it out without LFS content (`launch --worktree-path … --skip-lfs`).
 * @param {{ worktreePath: string, branch?: string | null, repo?: string, candidates?: string[], onlyRegistered?: boolean, dryRun?: boolean, skipLfs?: boolean }} opts
 */
export function recreateMissingWorktree({ worktreePath, branch, repo, candidates = [], onlyRegistered = false, dryRun = false, skipLfs = false }, deps = {}) {
  if (!worktreePath || (deps.existsSync ?? existsSync)(worktreePath)) return null;
  const gitDeps = dryRun ? { ...deps, dryRun: true } : deps;
  const wtPath = normalizePathNative(worktreePath);
  const name = branch ? String(branch).replace(/^refs\/heads\//, "") : "";
  const at = { worktreePath: wtPath };
  if (!name) {
    throw worktreeRefusal("worktree-missing", `The worktree ${wtPath} is gone and no branch is recorded for it, so it can't be made again.`, "Launch a new thread with --worktree --repo-path <repo> --branch <name>.", at);
  }
  const repos = repo ? [repo] : repoCandidates(wtPath, candidates, gitDeps);
  const has = (r) => resolveCommit(`refs/heads/${name}`, r, gitDeps) || resolveCommit(`refs/remotes/origin/${name}`, r, gitDeps);
  const registeredIn = repos.find((r) => {
    try {
      return listWorktrees(r, gitDeps).some((l) => pathsEqual(l.path, wtPath));
    } catch {
      return false;
    }
  });
  if (onlyRegistered && !registeredIn) return null;
  const repoPath = registeredIn ?? repos.find((r) => has(r)) ?? repos[0];
  if (!repoPath) {
    throw worktreeRefusal(
      "worktree-missing",
      `The worktree ${wtPath} is gone, and no repository it belongs to was found (looked next to it${candidates.length ? " and in the project's folder" : ""}).`,
      "Launch a new thread with --worktree --repo-path <repo> --branch <name> on the same branch.",
      at,
    );
  }
  /**
   * `-f` (needed while git still lists the missing folder) also lifts git's own check that the branch isn't checked out
   * elsewhere, so that is checked here, from a fresh list, right before the add (after any fetch).
   */
  const assertFree = () => {
    const lines = listWorktrees(repoPath, gitDeps);
    const holder = lines.find((l) => l.branch === `refs/heads/${name}` && !pathsEqual(l.path, wtPath) && (deps.existsSync ?? existsSync)(l.path));
    if (holder) {
      throw worktreeRefusal(
        "worktree-branch-checked-out",
        `The worktree ${wtPath} is gone, and its branch "${name}" is checked out in ${normalizePathNative(holder.path)}, so it wasn't made again.`,
        `Work in ${normalizePathNative(holder.path)}, or switch it to another branch and try again.`,
        at,
      );
    }
    return lines.some((l) => pathsEqual(l.path, wtPath));
  };
  assertFree();
  let from = "local";
  const tail = [];
  const localSha = resolveCommit(`refs/heads/${name}`, repoPath, gitDeps);
  let originSha = null;
  if (localSha) {
    tail.push(wtPath, name);
  } else {
    // Only origin's copy is left. A branch origin says it doesn't have is gone, whatever copy was fetched before; when
    // origin can't be asked (offline), the last fetched copy is used.
    const onOrigin = remoteHasBranch(repoPath, name, gitDeps);
    if (onOrigin && !dryRun) runGit(["fetch", "--no-tags", "origin", `+refs/heads/${name}:refs/remotes/origin/${name}`], repoPath, gitDeps);
    originSha = resolveCommit(`refs/remotes/origin/${name}`, repoPath, gitDeps);
    if (onOrigin === false || (!onOrigin && !originSha)) {
      throw worktreeRefusal(
        "worktree-branch-gone",
        `The worktree ${wtPath} is gone, and its branch "${name}" is neither a local branch nor on origin, so it can't be made again.`,
        "Launch a new thread on a new branch (launch --worktree --repo-path <repo> --branch <name>).",
        at,
      );
    }
    from = "origin";
    tail.push("--track", "-b", name, wtPath, `refs/remotes/origin/${name}`);
  }
  if (dryRun) {
    return { path: wtPath, branch: name, from, headSha: localSha ?? originSha ?? null, repoPath: normalizePathNative(repoPath), dryRun: true };
  }
  const registered = assertFree();
  try {
    const args = ["add", ...(registered ? ["-f"] : []), ...tail];
    const made = addWorktree(args, repoPath, { ...deps, env: skipLfs ? SKIP_LFS_ENV : null });
    if (made.status !== 0) throw new Error(`git worktree ${args.join(" ")} failed in ${repoPath}: ${(made.stderr || made.stdout || "").trim().slice(0, 400)}`);
  } catch (e) {
    throw worktreeRefusal("worktree-missing", `The worktree ${wtPath} is gone and making it again failed: ${redactSecrets(e.message)}`, "Check the repository, then try again.", at);
  }
  return { path: wtPath, branch: name, from, headSha: runGit(["rev-parse", "HEAD"], wtPath, deps).trim(), repoPath: normalizePathNative(repoPath) };
}

/** Whether origin has branch `name` (`git ls-remote --exit-code`): true, false, or null when origin can't be asked. */
function remoteHasBranch(repo, name, deps) {
  const r = (deps.spawnSync ?? spawnSync)("git", ["ls-remote", "--exit-code", "--heads", "origin", `refs/heads/${name}`], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (r.status === 0) return true;
  // 2: the remote answered, without that ref.
  return r.status === 2 ? false : null;
}
