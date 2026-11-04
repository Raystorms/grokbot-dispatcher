import { readdirSync } from "node:fs";
import { expandHome } from "../paths.js";
import { redactSecrets } from "../redact.js";
import { addWorktreeClaim, consumeWorktreeClaim, tryClaimWorktree } from "../state/worktree-claims.js";
import { botWorktreeTag } from "../state/bots.js";
import { setWorktreeSkipLfs, skipLfsByPath } from "../state/worktree-options.js";
import { withPreparedWorktree } from "./prepared.js";
import { planBotWorktree, assertSafeToReuseWithDefault, explainBotWorktrees, lookupByPath } from "./plan.js";
import { isPathBusy, pathsEqual, listBotWorktrees, parseBotWorktreeDirName, worktreePathDirname, normalizePathNative } from "./paths.js";
import {
  runGit,
  parseWorktreeList,
  gatherWorktreeState,
  gatherBranchTarget,
  executeWorktreePlan,
  resolveRepoPath,
  worktreeRefusal,
} from "./git-runner.js";

function occupiedIndicesOnDisk(repoPath, worktreeTag) {
  const parent = worktreePathDirname(resolveRepoPath(repoPath));
  let names;
  try {
    names = readdirSync(parent);
  } catch {
    return [];
  }
  return names
    .map((name) => parseBotWorktreeDirName(name, repoPath, worktreeTag))
    .filter((n) => n !== null);
}

/**
 * The `worktree` command: find, resume or create this bot's worktree for `branch` (see
 * docs/reference.md). One `git fetch origin --prune` runs first; `--explain` still answers from the
 * refs already there when that fetch fails (offline), with a `warning`. `botId` keys the bot's claims and
 * options; its worktree folders are named after `worktreeTag` (default: the bot's, lib/state/bots.js).
 */
export async function runWorktreeCommand(
  { botId, worktreeTag = botWorktreeTag(botId), repoPath, branch: requestedBranch, base, explainOnly = false, skipLfs = false },
  deps = {},
) {
  // One name for every probe and the plan: `refs/heads/B` and `B` are the same branch.
  const branch = requestedBranch ? String(requestedBranch).replace(/^refs\/heads\//, "") : requestedBranch;
  const repo = normalizePathNative(resolveRepoPath(expandHome(repoPath)));
  let fetchWarning = null;
  try {
    runGit(["fetch", "origin", "--prune"], repo, deps);
  } catch (e) {
    if (!explainOnly) throw e;
    fetchWarning = `git fetch origin failed, so this uses the refs from the last fetch: ${redactSecrets(e.message)}`;
  }
  const listOut = runGit(["worktree", "list", "--porcelain"], repo, deps);
  const allLines = parseWorktreeList(listOut);
  const botTrees = listBotWorktrees(allLines, repo, worktreeTag);

  const resolveBusy = deps.resolveBusy ?? (() => Promise.resolve({ busyPaths: new Set(), heldPaths: new Set(), releasedPaths: new Set(), threadsChecked: false, pathReasons: new Map(), t3Reachable: true }));
  const { busyPaths, heldPaths, releasedPaths, threadsChecked, pathReasons, t3Reachable, warning } = await resolveBusy(botId, deps);

  // A busy worktree is never reused, so its state is not read (an agent may be working there). After a
  // failed fetch, nothing more goes to the network (a PR head missing here is not fetched).
  const { defaultBranch, porcelain, unpushedLog, mergedBranches, branchAncestorMerged, squashMerged, inProgress } =
    gatherWorktreeState(repo, botTrees.filter((wt) => !isPathBusy(wt.path, busyPaths)), fetchWarning ? { ...deps, offline: true } : deps);
  const skipLfsPaths = skipLfsByPath(botId, deps);

  const worktrees = explainBotWorktrees({
    repoPath: repo,
    worktreeTag,
    worktreeLines: allLines,
    porcelain,
    mergedBranches,
    branchAncestorMerged,
    squashMerged,
    inProgress,
    unpushedLog,
    defaultBranch,
    busyPaths,
    releasedPaths,
    pathReasons,
    skipLfsByPath: skipLfsPaths,
  });

  const warnings = [fetchWarning, warning].filter(Boolean);
  const explainPayload = {
    worktrees,
    t3Reachable,
    ...(warnings.length ? { warning: warnings.join(" ") } : {}),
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

  // Only this bot's own worktree, and only when no thread holds it, is looked into.
  const mayInspect = (p) => botTrees.some((wt) => pathsEqual(wt.path, p)) && !isPathBusy(p, heldPaths);
  const branchTarget = gatherBranchTarget(repo, { branch, base, defaultBranch, worktreeLines: allLines, mayInspect }, deps);

  const plan = planBotWorktree({
    repoPath: repo,
    worktreeTag,
    branch,
    branchTarget,
    worktreeLines: allLines,
    porcelain,
    mergedBranches,
    branchAncestorMerged,
    squashMerged,
    inProgress,
    unpushedLog,
    defaultBranch,
    busyPaths,
    releasedPaths,
    heldPaths,
    threadsChecked,
    pathReasons,
    occupiedIndices: occupiedIndicesOnDisk(repo, worktreeTag),
    skipLfs,
    skipLfsByPath: skipLfsPaths,
  });

  // A worktree settled threads left is reused whatever is in it (its plan reverts and saves first).
  if (plan.action === "reuse" && !plan.discard) {
    const at = (map) => lookupByPath(map, plan.path);
    assertSafeToReuseWithDefault({
      wtPath: plan.path,
      porcelain: at(porcelain),
      unpushedLog: at(unpushedLog),
      mergedBranches: at(mergedBranches),
      branchAncestorMerged: at(branchAncestorMerged),
      squashMerged: at(squashMerged),
      branch: plan.oldBranch,
      defaultBranch,
    });
  }

  // Reading the worktrees' state can take a while (gh, fetches): a thread may have taken this one since.
  // Its leftovers are only reverted when it is still released and free.
  if (plan.discard) {
    const now = await resolveBusy(botId, deps);
    if (isPathBusy(plan.path, now.busyPaths) || !isPathBusy(plan.path, now.releasedPaths)) {
      const shown = now.threadsChecked && now.t3Reachable !== false;
      throw worktreeRefusal(
        "worktree-held",
        shown
          ? `${normalizePathNative(plan.path)} was taken by a thread while it was being prepared, so nothing in it was reverted.`
          : `${normalizePathNative(plan.path)} could not be shown to be free again before reverting it (${redactSecrets(now.warning ?? "T3 could not be asked")}), so nothing in it was reverted.`,
        shown ? "Ask for a worktree again." : "Check that T3 is running and signed in, then ask again.",
        { worktreePath: normalizePathNative(plan.path) },
      );
    }
  }

  // Another request of this bot may have planned the same worktree: only the one that claims it first
  // goes on (its claim is dropped again if git fails).
  // A create claims its new path too: two requests may have planned the same next index.
  if (plan.action === "reuse" || plan.action === "create") {
    if (!(deps.tryClaimWorktree ?? tryClaimWorktree)(botId, { path: plan.path, branch: plan.branch }, Date.now(), deps)) {
      throw worktreeRefusal(
        "worktree-held",
        `${normalizePathNative(plan.path)} was taken by another request while it was being prepared, so nothing changed.`,
        "Ask for a worktree again.",
        { worktreePath: normalizePathNative(plan.path) },
      );
    }
    try {
      executeWorktreePlan(plan, deps);
    } catch (e) {
      (deps.consumeWorktreeClaim ?? consumeWorktreeClaim)(botId, plan.path, Date.now(), deps);
      throw e;
    }
  } else {
    executeWorktreePlan(plan, deps);
  }

  // Git already made or switched the worktree: if recording it fails, still name it.
  let headSha;
  try {
    (deps.addWorktreeClaim ?? addWorktreeClaim)(botId, { path: plan.path, branch: plan.branch }, Date.now(), deps);
    setWorktreeSkipLfs(botId, plan.path, plan.skipLfs, deps);
    headSha = runGit(["rev-parse", "HEAD"], plan.path, deps).trim();
  } catch (e) {
    throw withPreparedWorktree(e, { path: normalizePathNative(plan.path), branch: plan.branch });
  }

  return {
    ok: true,
    action: plan.action,
    reused: plan.action !== "create",
    path: normalizePathNative(plan.path),
    branch: plan.branch,
    defaultBranch,
    base: plan.base,
    baseSha: plan.baseSha,
    headSha,
    fastForwarded: plan.fastForward,
    ...(plan.baseIgnoredReason ? { baseIgnored: true, baseIgnoredReason: plan.baseIgnoredReason } : {}),
    ...(plan.skipLfs ? { skipLfs: true } : {}),
    ...(plan.squashMerged ? { reusedSquashMerged: plan.squashMerged } : {}),
    ...(plan.discard ? { reusedDiscarded: plan.discard } : {}),
    ...(plan.action === "resume" ? { note: resumeNote(plan) } : {}),
    ...explainPayload,
  };
}

function resumeNote(plan) {
  const how = plan.fastForward ? `fast-forwarded to ${plan.base}` : "as it is";
  const lfs = plan.skipLfsIgnored ? "; it has its LFS content, so --skip-lfs changed nothing" : "";
  return `reused this bot's worktree that already has ${plan.branch} checked out, ${how}${lfs}`;
}
