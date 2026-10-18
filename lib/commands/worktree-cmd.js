import { readdirSync } from "node:fs";
import { expandHome } from "../paths.js";
import { resolveBusyWorktreePaths } from "../worktree-busy.js";
import { addWorktreeClaim } from "../worktree-claims.js";
import {
  listBotWorktrees,
  planBotWorktree,
  assertSafeToReuseWithDefault,
  parseBotWorktreeDirName,
  worktreePathDirname,
  explainBotWorktrees,
  normalizePathNative,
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

export async function runWorktreeCommand(
  { botName, repoPath, branch, explainOnly = false },
  deps = {},
) {
  const repo = normalizePathNative(resolveRepoPath(expandHome(repoPath)));
  runGit(["fetch", "origin", "--prune"], repo, deps);
  const listOut = runGit(["worktree", "list", "--porcelain"], repo, deps);
  const allLines = parseWorktreeList(listOut);
  const botTrees = listBotWorktrees(allLines, repo, botName);

  const { busyPaths, pathReasons, t3Reachable, warning } = await resolveBusyWorktreePaths(
    botName,
    deps,
  );

  const { defaultBranch, porcelain, unpushedLog, mergedBranches, branchAncestorMerged } =
    gatherWorktreeState(repo, botName, botTrees, deps);

  const worktrees = explainBotWorktrees({
    repoPath: repo,
    botName,
    worktreeLines: allLines,
    porcelain,
    mergedBranches,
    branchAncestorMerged,
    unpushedLog,
    defaultBranch,
    busyPaths,
    pathReasons,
  });

  const explainPayload = {
    worktrees,
    t3Reachable,
    ...(warning ? { warning } : {}),
  };

  if (explainOnly) {
    return {
      ok: true,
      action: "explain",
      repoPath: repo,
      defaultBranch,
      ...explainPayload,
    };
  }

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
    branchAncestorMerged,
    unpushedLog,
    defaultBranch,
    busyPaths,
    pathReasons,
    occupiedIndices: occupiedIndicesOnDisk(repo, botName),
    checkedOutBranches,
    localBranchInfo,
  });

  if (plan.action === "reuse") {
    const wtPath = plan.path;
    const porcelainVal =
      porcelain[wtPath] ??
      Object.entries(porcelain).find(([k]) => normalizePathNative(k) === wtPath)?.[1] ??
      "";
    const unpushedVal =
      unpushedLog[wtPath] ??
      Object.entries(unpushedLog).find(([k]) => normalizePathNative(k) === wtPath)?.[1] ??
      "";
    const mergedVal =
      mergedBranches[wtPath] ??
      Object.entries(mergedBranches).find(([k]) => normalizePathNative(k) === wtPath)?.[1];
    const ancestorVal =
      branchAncestorMerged[wtPath] ??
      Object.entries(branchAncestorMerged).find(([k]) => normalizePathNative(k) === wtPath)?.[1];

    assertSafeToReuseWithDefault({
      wtPath,
      porcelain: porcelainVal,
      unpushedLog: unpushedVal,
      mergedBranches: mergedVal,
      branchAncestorMerged: ancestorVal,
      branch: plan.oldBranch,
      defaultBranch,
    });
  }

  executeWorktreePlan(plan, deps);

  addWorktreeClaim(botName, { path: plan.path, branch: plan.branch });

  return {
    ok: true,
    action: plan.action,
    path: normalizePathNative(plan.path),
    branch: plan.branch,
    defaultBranch,
    ...explainPayload,
  };
}
