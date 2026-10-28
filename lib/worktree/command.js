import { readdirSync } from "node:fs";
import { expandHome } from "../paths.js";
import { resolveBusyWorktreePaths } from "./busy.js";
import { addWorktreeClaim } from "../worktree-claims.js";
import { setWorktreeSkipLfs, skipLfsByPath } from "../worktree-options.js";
import { withPreparedWorktree } from "./prepared.js";
import { planBotWorktree, assertSafeToReuseWithDefault, explainBotWorktrees } from "./plan.js";
import { listBotWorktrees, parseBotWorktreeDirName, worktreePathDirname, normalizePathNative } from "./paths.js";
import {
  runGit,
  parseWorktreeList,
  gatherWorktreeState,
  executeWorktreePlan,
  resolveRepoPath,
  listCheckedOutBranches,
  gatherLocalBranchReuseInfo,
  refExists,
} from "./git-runner.js";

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
  { botName, repoPath, branch: requestedBranch, explainOnly = false, skipLfs = false },
  deps = {},
) {
  // One name for every probe and the plan: `refs/heads/B` and `B` are the same branch.
  const branch = requestedBranch ? String(requestedBranch).replace(/^refs\/heads\//, "") : requestedBranch;
  const repo = normalizePathNative(resolveRepoPath(expandHome(repoPath)));
  runGit(["fetch", "origin", "--prune"], repo, deps);
  const listOut = runGit(["worktree", "list", "--porcelain"], repo, deps);
  const allLines = parseWorktreeList(listOut);
  const botTrees = listBotWorktrees(allLines, repo, botName);

  const { busyPaths, pathReasons, claimedPaths, threadPaths, threadsChecked, t3Reachable, warning } =
    await resolveBusyWorktreePaths(botName, deps);

  const { defaultBranch, porcelain, unpushedLog, mergedBranches, branchAncestorMerged, squashMerged } =
    gatherWorktreeState(repo, botName, botTrees, deps);
  const skipLfsPaths = skipLfsByPath(botName, deps);

  const worktrees = explainBotWorktrees({
    repoPath: repo,
    botName,
    worktreeLines: allLines,
    porcelain,
    mergedBranches,
    branchAncestorMerged,
    squashMerged,
    unpushedLog,
    defaultBranch,
    busyPaths,
    pathReasons,
    skipLfsByPath: skipLfsPaths,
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
  const remoteBranchExists = branch ? refExists(`refs/remotes/origin/${branch}`, repo, deps) : false;

  const plan = planBotWorktree({
    repoPath: repo,
    botName,
    branch,
    worktreeLines: allLines,
    porcelain,
    mergedBranches,
    branchAncestorMerged,
    squashMerged,
    unpushedLog,
    defaultBranch,
    busyPaths,
    pathReasons,
    occupiedIndices: occupiedIndicesOnDisk(repo, botName),
    checkedOutBranches,
    localBranchInfo,
    remoteBranchExists,
    skipLfs,
    skipLfsByPath: skipLfsPaths,
    claimedPaths,
    threadPaths,
    threadsChecked,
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
    const squashVal =
      squashMerged[wtPath] ??
      Object.entries(squashMerged).find(([k]) => normalizePathNative(k) === wtPath)?.[1];

    assertSafeToReuseWithDefault({
      wtPath,
      porcelain: porcelainVal,
      unpushedLog: unpushedVal,
      mergedBranches: mergedVal,
      branchAncestorMerged: ancestorVal,
      squashMerged: squashVal,
      branch: plan.oldBranch,
      defaultBranch,
    });
  }

  executeWorktreePlan(plan, deps);

  // Git already made or switched the worktree: if recording it fails, still name it.
  try {
    (deps.addWorktreeClaim ?? addWorktreeClaim)(botName, { path: plan.path, branch: plan.branch });
    setWorktreeSkipLfs(botName, plan.path, plan.skipLfs, deps);
  } catch (e) {
    throw withPreparedWorktree(e, { path: normalizePathNative(plan.path), branch: plan.branch });
  }

  return {
    ok: true,
    action: plan.action,
    path: normalizePathNative(plan.path),
    branch: plan.branch,
    defaultBranch,
    ...(plan.skipLfs ? { skipLfs: true } : {}),
    ...(plan.squashMerged ? { reusedSquashMerged: plan.squashMerged } : {}),
    ...(plan.action === "resume"
      ? { note: `reused this bot's worktree that already has ${plan.branch} checked out, as it is` }
      : {}),
    ...explainPayload,
  };
}
