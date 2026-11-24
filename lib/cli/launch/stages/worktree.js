import { existsSync } from "node:fs";
import { expandHome } from "../../../paths.js";
import { setWorktreeSkipLfs, skipLfsByPath } from "../../../state/worktree-options.js";
import { listThreads } from "../../../state/thread-store.js";
import { assertWorktreeOnBranch } from "../../../worktree/git-runner.js";
import { pathsEqual } from "../../../worktree/paths.js";
import { lookupByPath } from "../../../worktree/plan.js";
import { checkWorktreeHasPullRequest } from "../../../worktree/pr-checks.js";
import { recreateMissingWorktree } from "../../../worktree/recreate.js";
import { projectRoot } from "../../../worktree/thread-worktree.js";
import { skipLfsUnusedWarning } from "../check.js";
import { checkoutOf } from "../checkout.js";
import { problem } from "../result.js";

/**
 * A --worktree-path that is gone, made again on its branch (lib/worktree/recreate.js): one git still has registered,
 * or one of the bot's threads worked in. Any other missing path (a typo) is never created. The project's folder is
 * only asked for a path a thread vouches for: otherwise the backend isn't asked anything yet.
 */
async function recreated({ bot, worker, project, values, flags }, wtPath) {
  if (existsSync(wtPath)) return null;
  const known = listThreads({ bot }).some((r) => r.worktreePath && pathsEqual(r.worktreePath, wtPath));
  let root = null;
  if (known) {
    await worker.connect();
    root = await projectRoot(worker, project);
  }
  const made = recreateMissingWorktree({ worktreePath: wtPath, branch: values.branch, candidates: root ? [root] : [], onlyRegistered: !known, skipLfs: Boolean(flags["skip-lfs"]) });
  // Made again with or without LFS content: its record says which (an old skip-LFS mark would be wrong now).
  if (made) setWorktreeSkipLfs(bot, made.path, Boolean(flags["skip-lfs"]));
  return made;
}

/** `--worktree-path` with `--branch`: made again if it is gone, else used as it is. */
async function givenWorktree(ctx) {
  const { bot, values, flags, parsed } = ctx;
  const { pr } = parsed;
  const wtPath = expandHome(values["worktree-path"]);
  const worktreeRecreated = await recreated(ctx, wtPath);
  // The backend records the branch with the thread, so the tree must really be on it; checked before it is asked anything.
  assertWorktreeOnBranch(wtPath, values.branch);
  // Used as it is: with --pr it must already have the pull request's head (worktree-not-on-pr otherwise).
  let prHead = null;
  try {
    prHead = pr !== null ? checkWorktreeHasPullRequest({ worktreePath: wtPath, pr }) : null;
  } catch (e) {
    // Made again just now, before the check: kept, and named.
    if (worktreeRecreated) e.message += ` (the worktree ${worktreeRecreated.path} was made again on ${worktreeRecreated.branch} before this check, and is kept)`;
    throw e;
  }
  const skipLfs = flags["skip-lfs"] ? Boolean(worktreeRecreated) || Boolean(lookupByPath(skipLfsByPath(bot), wtPath)) : false;
  return {
    worktreeInfo: { path: wtPath, branch: values.branch, ...(skipLfs ? { skipLfs } : {}) },
    worktreeRecreated,
    preparedWorktree: null,
    checkout: prHead ? { branch: values.branch, pr: { number: prHead.number, from: prHead.from, headSha: prHead.headSha } } : null,
    /** What using a --worktree-path as it is left out (a --skip-lfs it had no use for). */
    worktreeWarnings: flags["skip-lfs"] && !skipLfs ? [skipLfsUnusedWarning(wtPath)] : [],
  };
}

/** A worktree grokbot-dispatcher prepares from --repo-path (or the project's folder). */
async function preparedWorktree({ bot, worker, project, values, flags, parsed }) {
  const { pr } = parsed;
  await worker.connect();
  const repoPath = values["repo-path"] ?? (await projectRoot(worker, project));
  if (!repoPath) {
    throw Object.assign(new Error(`--worktree needs --repo-path: the project "${project}" has no folder the ${worker.backend} backend knows`), {
      code: "worktree-missing",
      hint: "Pass --repo-path <the repository's folder>.",
    });
  }
  const wt = await worker.worktrees.prepare({
    botId: bot,
    repoPath,
    branch: values.branch,
    base: values.base,
    ...(pr !== null ? { pr } : {}),
    skipLfs: Boolean(flags["skip-lfs"]),
  });
  const worktreeInfo = { path: wt.path, branch: wt.branch, skipLfs: Boolean(wt.skipLfs) };
  const checkout = checkoutOf(wt);
  if (wt.pr) checkout.pr = wt.pr;
  if (wt.upstream) checkout.upstream = wt.upstream;
  return {
    worktreeInfo,
    worktreeRecreated: wt.recreated ? { path: wt.path, branch: wt.branch, ...wt.recreated } : null,
    // Set once grokbot-dispatcher made or switched a worktree, so a failure before the thread exists names it.
    preparedWorktree: worktreeInfo,
    checkout,
    worktreeWarnings: [],
  };
}

/**
 * `--worktree`: the worktree the thread runs in. Its patch: `worktreeInfo` (its path, branch and skipLfs),
 * `worktreeRecreated` (a --worktree-path whose folder was gone, made again), `preparedWorktree` (one grokbot-dispatcher
 * prepared), `checkout` (what was done to the branch) and `worktreeWarnings`.
 */
async function run(ctx) {
  if (!ctx.flags.worktree) return { worktreeInfo: null, worktreeRecreated: null, preparedWorktree: null, checkout: null, worktreeWarnings: [] };
  try {
    return ctx.values["worktree-path"] && ctx.values.branch ? await givenWorktree(ctx) : await preparedWorktree(ctx);
  } catch (e) {
    ctx.keyFailed(e);
    return problem(e);
  }
}

export const stage = { name: "worktree", run };
