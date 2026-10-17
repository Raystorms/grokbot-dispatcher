import path from "node:path";
import { expandHome } from "../paths.js";
import { busyWorktreePaths } from "../thread-log.js";
import {
  listBotWorktrees,
  planBotWorktree,
  assertSafeToReuseWithDefault,
} from "../worktree.js";
import {
  runGit,
  parseWorktreeList,
  gatherWorktreeState,
  executeWorktreePlan,
  resolveRepoPath,
} from "../git-runner.js";

export function runWorktreeCommand({ botName, repoPath, branch }, deps = {}) {
  const repo = resolveRepoPath(expandHome(repoPath));
  runGit(["fetch", "origin", "--prune"], repo, deps);
  const listOut = runGit(["worktree", "list", "--porcelain"], repo, deps);
  const allLines = parseWorktreeList(listOut);
  const botTrees = listBotWorktrees(allLines, repo, botName);
  const busy = busyWorktreePaths(botName);

  const { defaultBranch, porcelain, unpushedLog, mergedBranches } = gatherWorktreeState(
    repo,
    botName,
    botTrees,
    deps,
  );

  const plan = planBotWorktree({
    repoPath: repo,
    botName,
    branch,
    worktreeLines: allLines,
    porcelain,
    mergedBranches,
    unpushedLog,
    defaultBranch,
    busyPaths: busy,
  });

  if (plan.action === "reuse") {
    const wtPath = plan.path;
    assertSafeToReuseWithDefault({
      wtPath,
      porcelain: porcelain[wtPath],
      unpushedLog: unpushedLog[wtPath],
      mergedBranches: mergedBranches[wtPath],
      branch: plan.oldBranch,
      defaultBranch,
    });
  }

  executeWorktreePlan(plan, deps);

  return {
    ok: true,
    action: plan.action,
    path: plan.path,
    branch: plan.branch,
    defaultBranch,
  };
}
