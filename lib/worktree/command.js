import path from "node:path";
import { existsSync, readdirSync } from "node:fs";
import { projectUpstream, readSettings } from "../state/settings.js";
import { checkPullRequestHead, checkUpstreamStart, fetchPullRequestHead, fetchUpstreamStart } from "./upstream.js";
import { recreateMissingWorktree } from "./recreate.js";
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
  hasOriginRemote,
  NO_ORIGIN_NOTE,
  executeWorktreePlan,
  resolveRepoPath,
  refExists,
  worktreeRefusal,
} from "./git-runner.js";

/** The main checkout of the repository `repo` is a checkout of (itself for the main one), or null. */
function mainCheckout(repo, deps) {
  try {
    // Relative to `repo` or absolute, as git gives it (no --path-format: git < 2.31).
    const common = path.resolve(repo, runGit(["rev-parse", "--git-common-dir"], repo, deps).trim());
    return path.basename(common) === ".git" ? path.dirname(common) : null;
  } catch {
    return null;
  }
}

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
 * With the project's `upstream` set (lib/state/settings.js), a new branch starts from the upstream's default branch,
 * fetched first. `pr`: the branch (default `pr-<n>`) starts from that pull request's head, fetched from the upstream
 * (else origin). A bot worktree whose folder is gone is never inspected or reused; when it has the requested branch,
 * it is made again there (`recreated`).
 */
export async function runWorktreeCommand(
  { botId, worktreeTag = botWorktreeTag(botId), repoPath, branch: requestedBranch, base: requestedBase, pr = null, explainOnly = false, dryRun = false, skipLfs = false },
  deps = {},
) {
  // One name for every probe and the plan: `refs/heads/B` and `B` are the same branch.
  let branch = requestedBranch ? String(requestedBranch).replace(/^refs\/heads\//, "") : requestedBranch;
  let base = requestedBase;
  const repo = normalizePathNative(resolveRepoPath(expandHome(repoPath)));
  let fetchWarning = null;
  // No `origin` (a local-only repository): nothing to fetch, and the branch is made from the local default branch.
  const remote = hasOriginRemote(repo, deps);
  if (remote && !dryRun) {
    try {
      runGit(["fetch", "origin", "--prune"], repo, deps);
    } catch (e) {
      if (!explainOnly) throw e;
      fetchWarning = `git fetch origin failed, so this uses the refs from the last fetch: ${redactSecrets(e.message)}`;
    }
  }
  // Set on the repository's folder: a worktree of it (`next --branch` passes its finished thread's) finds it there.
  const settings = deps.upstream === undefined ? (deps.readSettings ?? readSettings)() : null;
  const upstream = deps.upstream !== undefined ? deps.upstream : (projectUpstream(repo, settings) ?? projectUpstream(mainCheckout(repo, deps), settings));
  let prHead = null;
  if (pr != null && !explainOnly) {
    prHead = dryRun ? checkPullRequestHead(repo, pr, upstream, deps) : fetchPullRequestHead(repo, pr, upstream, deps);
    if (!dryRun) base = prHead.ref;
    branch ||= `pr-${pr}`;
  }
  // Where a new branch starts when nothing else says: the upstream's default branch, fetched now. Not needed (nor
  // fetched) for a branch origin has, which starts from origin's copy.
  const onOrigin = remote && branch ? refExists(`refs/remotes/origin/${branch}`, repo, deps) : false;
  const start = upstream && !base && !prHead && !onOrigin && !explainOnly
    ? (dryRun ? checkUpstreamStart(repo, upstream, deps) : fetchUpstreamStart(repo, upstream, deps))
    : null;
  // With no origin, a project upstream (an explicit setting) still decides where a new branch starts, and `--pr` comes from it.
  const localOnly = !remote && !start && !prHead;
  const exists = deps.existsSync ?? existsSync;
  let allLines = parseWorktreeList(runGit(["worktree", "list", "--porcelain"], repo, deps));
  let botTrees = listBotWorktrees(allLines, repo, worktreeTag);

  const resolveBusy = deps.resolveBusy ?? (() => Promise.resolve({ busyPaths: new Set(), heldPaths: new Set(), releasedPaths: new Set(), threadsChecked: false, pathReasons: new Map(), t3Reachable: true }));
  const { busyPaths, heldPaths, releasedPaths, threadsChecked, pathReasons, t3Reachable, warning } = await resolveBusy(botId, deps);

  // A busy worktree is never reused, so its state is not read (an agent may be working there). After a
  // failed fetch, nothing more goes to the network (a PR head missing here is not fetched).
  // The requested branch's own worktree whose folder is gone (a cleanup removed it), no thread holding it: made again
  // there, so it is resumed as if it had never gone.
  let recreated = null;
  const goneHolder = branch && !explainOnly ? botTrees.find((wt) => wt.branch === `refs/heads/${branch}` && !exists(wt.path)) : null;
  if (goneHolder && !isPathBusy(goneHolder.path, heldPaths)) {
    recreated = recreateMissingWorktree({ worktreePath: goneHolder.path, branch, repo, dryRun }, deps);
    if (!dryRun) {
      allLines = parseWorktreeList(runGit(["worktree", "list", "--porcelain"], repo, deps));
      botTrees = listBotWorktrees(allLines, repo, worktreeTag);
    }
  }
  // A folder that is gone has no state to read: it is never reused (its state stays unknown).
  const { defaultBranch, defaultRef, porcelain, unpushedLog, mergedBranches, branchAncestorMerged, squashMerged, inProgress } =
    gatherWorktreeState(repo, botTrees.filter((wt) => !isPathBusy(wt.path, busyPaths) && exists(wt.path)), fetchWarning || !remote || dryRun ? { ...deps, offline: true } : deps, { remote });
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
    defaultRef,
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
  // In dry-run with --pr or an unfetched upstream commit, avoid git merge-base against an unfetched SHA.
  let branchTarget;
  if (dryRun && prHead && !refExists(prHead.sha, repo, deps)) {
    const holder = branch ? allLines.find((l) => l.branch === `refs/heads/${branch}`) : null;
    branchTarget = {
      branch: branch || null,
      target: `${prHead.from}/pull/${prHead.number}`,
      targetSha: prHead.sha,
      explicitBase: true,
      localSha: branch && refExists(`refs/heads/${branch}`, repo, deps) ? runGit(["rev-parse", `refs/heads/${branch}`], repo, deps).trim() : null,
      remoteRef: null,
      remoteSha: null,
      relation: null,
      checkedOutAt: holder ? { path: holder.path, clean: recreated?.dryRun && pathsEqual(holder.path, recreated.path) ? true : null } : null,
    };
  } else if (dryRun && start && !refExists(start.targetSha, repo, deps)) {
    const holder = branch ? allLines.find((l) => l.branch === `refs/heads/${branch}`) : null;
    branchTarget = {
      branch: branch || null,
      target: start.target,
      targetSha: start.targetSha,
      explicitBase: false,
      localSha: branch && refExists(`refs/heads/${branch}`, repo, deps) ? runGit(["rev-parse", `refs/heads/${branch}`], repo, deps).trim() : null,
      remoteRef: null,
      remoteSha: null,
      relation: null,
      checkedOutAt: holder ? { path: holder.path, clean: recreated?.dryRun && pathsEqual(holder.path, recreated.path) ? true : null } : null,
    };
  } else {
    branchTarget = gatherBranchTarget(repo, { branch, base, defaultBranch, defaultRef, start, remote, worktreeLines: allLines, mayInspect }, deps);
    // A gone worktree that would be recreated starts clean on disk.
    if (dryRun && recreated?.dryRun && branchTarget.checkedOutAt && pathsEqual(branchTarget.checkedOutAt.path, recreated.path)) {
      branchTarget = { ...branchTarget, checkedOutAt: { ...branchTarget.checkedOutAt, clean: true } };
    }
  }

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
    defaultRef,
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
      defaultRef,
    });
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      action: plan.action,
      reused: plan.action !== "create",
      path: normalizePathNative(plan.path),
      branch: plan.branch,
      defaultBranch,
      base: plan.base,
      baseSha: plan.baseSha,
      fastForwarded: plan.fastForward,
      ...(plan.baseIgnoredReason ? { baseIgnored: true, baseIgnoredReason: plan.baseIgnoredReason } : {}),
      ...(plan.skipLfs ? { skipLfs: true } : {}),
      ...(plan.skipLfsIgnored ? { skipLfsIgnored: true } : {}),
      ...(plan.squashMerged ? { reusedSquashMerged: plan.squashMerged } : {}),
      ...(plan.discard ? { reusedDiscarded: plan.discard } : {}),
      ...(plan.action === "resume" || localOnly ? { note: [plan.action === "resume" && resumeNote(plan), localOnly && NO_ORIGIN_NOTE].filter(Boolean).join(". ") } : {}),
      ...(localOnly ? { branchedLocally: true } : {}),
      ...(recreated ? { wouldRecreate: { from: recreated.from } } : {}),
      ...(prHead ? { pr: { number: prHead.number, from: prHead.from, headSha: prHead.sha } } : {}),
      ...(start ? { upstream: { name: upstream, defaultBranch: start.defaultBranch } } : {}),
      ...explainPayload,
    };
  }

  const wtPath = normalizePathNative(plan.path);
  const held = (message, hint = "Ask for a worktree again.") => worktreeRefusal("worktree-held", message, hint, { worktreePath: wtPath });
  // Reading the worktrees' state can take a while (gh, fetches): a thread may have taken this one since.
  // Its leftovers are only reverted when it is still released and free.
  if (plan.discard) {
    const now = await resolveBusy(botId, deps);
    if (isPathBusy(plan.path, now.busyPaths) || !isPathBusy(plan.path, now.releasedPaths)) {
      throw now.threadsChecked && now.t3Reachable !== false
        ? held(`${wtPath} was taken by a thread while it was being prepared, so nothing in it was reverted.`)
        : held(
            `${wtPath} could not be shown to be free again before reverting it (${redactSecrets(now.warning ?? "T3 could not be asked")}), so nothing in it was reverted.`,
            "Check that T3 is running and signed in, then ask again.",
          );
    }
  }

  // Another request of this bot may have planned the same worktree (a free one, or the same next
  // index): only the one that claims it first goes on, and its claim is dropped again if git fails.
  // A resume takes its worktree whatever the claim says.
  const claimed = plan.action !== "resume";
  if (claimed && !(deps.tryClaimWorktree ?? tryClaimWorktree)(botId, { path: plan.path, branch: plan.branch }, Date.now(), deps)) {
    throw held(`${wtPath} was taken by another request while it was being prepared, so nothing changed.`);
  }
  try {
    executeWorktreePlan(plan, deps);
  } catch (e) {
    if (claimed) (deps.consumeWorktreeClaim ?? consumeWorktreeClaim)(botId, plan.path, Date.now(), deps);
    throw e;
  }

  // Git already made or switched the worktree: if recording it fails, still name it. The claim is
  // written again so its 30 minutes start now, after git (and records a resume's).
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
    ...(plan.action === "resume" || localOnly ? { note: [plan.action === "resume" && resumeNote(plan), localOnly && NO_ORIGIN_NOTE].filter(Boolean).join(". ") } : {}),
    ...(localOnly ? { branchedLocally: true } : {}),
    ...(recreated ? { recreated: { from: recreated.from } } : {}),
    ...(prHead ? { pr: { number: prHead.number, from: prHead.from, headSha: prHead.sha } } : {}),
    ...(start ? { upstream: { name: upstream, defaultBranch: start.defaultBranch } } : {}),
    ...explainPayload,
  };
}

function resumeNote(plan) {
  const how = plan.fastForward ? `fast-forwarded to ${plan.base}` : "as it is";
  const lfs = plan.skipLfsIgnored ? "; it has its LFS content, so --skip-lfs changed nothing" : "";
  return `reused this bot's worktree that already has ${plan.branch} checked out, ${how}${lfs}`;
}
