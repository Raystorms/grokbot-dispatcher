import { readdirSync } from "node:fs";
import { expandHome } from "../paths.js";
import { busyWorktreePaths } from "../thread-log.js";
import { addWorktreeClaim } from "../worktree-claims.js";
import {
  listBotWorktrees,
  planBotWorktree,
  assertSafeToReuseWithDefault,
  parseBotWorktreeDirName,
  worktreePathDirname,
} from "../worktree.js";
import {
  runGit,
  parseWorktreeList,
  gatherWorktreeState,
  executeWorktreePlan,
  resolveRepoPath,
  listCheckedOutBranches,
  gatherLocalBranchReuseInfo,
} from "../git-runner.js";

function occupiedIndicesOnDisk(repoPath, botName) {
  const parent = worktreePathDirname(resolveRepoPath(repoPath));
  let names;
  try {
    names = readdirSync(parent);
  } catch {
    return [];
  }
  return names
    .map((name) => parseBotWorktreeDirName(name, repoPath, botName))
    .filter((n) => n !== null);
}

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

  const checkedOutBranches = listCheckedOutBranches(allLines);
  const localBranchInfo = branch
    ? gatherLocalBranchReuseInfo(repo, defaultBranch, branch, deps)
    : null;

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
    occupiedIndices: occupiedIndicesOnDisk(repo, botName),
    checkedOutBranches,
    localBranchInfo,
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

  addWorktreeClaim(botName, { path: plan.path, branch: plan.branch });

  return {
    ok: true,
    action: plan.action,
    path: plan.path,
    branch: plan.branch,
    defaultBranch,
  };
}
