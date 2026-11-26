import { projectUpstream, readSettings } from "../state/settings.js";
import { checkPullRequestHead, fetchPullRequestHead, mainCheckout } from "./upstream.js";
import { expandHome } from "../paths.js";
import { normalizePathNative } from "../fs-paths.js";
import { resolveCommit, relation, worktreeRefusal } from "./git-runner.js";

/** The repository `at` (a worktree or the main checkout) belongs to, and the project upstream its `--pr` heads come from. */
function repoAndUpstream(at, gitDeps, deps) {
  const repo = normalizePathNative(mainCheckout(at, gitDeps) ?? at);
  const upstream = deps.upstream !== undefined ? deps.upstream : projectUpstream(repo, (deps.readSettings ?? readSettings)());
  return { repo, upstream };
}

/**
 * `launch --worktree-path P --branch B --pr N`: P is used as it is, so it must already have pull request N's head (be at
 * it, or ahead of it with commits of its own). The head is fetched as any `--pr` is (from the project's upstream, else
 * origin); a dry run only reads it (`git ls-remote`) and, when that commit isn't here yet, can't tell (`verified:
 * false`). Refuses with `worktree-not-on-pr` when P is behind the head or has diverged from it, and `pr-not-found` as
 * any `--pr` does.
 * @returns {{ number: number, from: string, headSha: string, verified: boolean }}
 */
export function checkWorktreeHasPullRequest({ worktreePath, pr, dryRun = false }, deps = {}) {
  const gitDeps = dryRun ? { ...deps, dryRun: true } : deps;
  const wt = normalizePathNative(expandHome(worktreePath));
  const { repo, upstream } = repoAndUpstream(wt, gitDeps, deps);
  const head = dryRun ? checkPullRequestHead(repo, pr, upstream, gitDeps) : fetchPullRequestHead(repo, pr, upstream, gitDeps);
  const out = { number: head.number, from: head.from, headSha: head.sha };
  // Only a dry run can get here without the commit: it reads the head without fetching it.
  if (!resolveCommit(head.sha, repo, gitDeps)) return { ...out, verified: false };
  const at = resolveCommit("HEAD", wt, gitDeps);
  const rel = at ? relation(at, head.sha, wt, gitDeps) : "diverged";
  if (rel === "equal" || rel === "ahead") return { ...out, verified: true };
  throw worktreeRefusal(
    "worktree-not-on-pr",
    `${wt} doesn't have pull request #${pr}'s head (${head.sha.slice(0, 12)} on ${head.from}): it is ${rel === "behind" ? "behind it" : "diverged from it"}.`,
    `Bring ${wt} to the pull request's head first, or drop --pr to use it as it is, or drop --worktree-path and pass --repo-path <repo> --pr ${pr} so grokbot-dispatcher prepares a worktree at that head.`,
    { worktreePath: wt },
  );
}

/**
 * Read-only: pull request `pr`'s head as `--pr` would fetch it for the repository at `repoPath` (a worktree of it
 * serves), `{ number, ref, sha, from }`, via `git ls-remote`; refuses with `pr-not-found` as the fetch would. For a
 * command that must know the PR is there before it changes anything (`next --pr` settles first).
 */
export function checkPullRequestExists(repoPath, pr, deps = {}) {
  const gitDeps = { ...deps, dryRun: true };
  const at = normalizePathNative(expandHome(repoPath));
  const { repo, upstream } = repoAndUpstream(at, gitDeps, deps);
  return checkPullRequestHead(repo, pr, upstream, gitDeps);
}
