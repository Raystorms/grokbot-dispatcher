import { existsSync, readdirSync } from "node:fs";
import { projectUpstream, readSettings } from "../state/settings.js";
import { checkPullRequestHead, checkUpstreamStart, fetchPullRequestHead, fetchUpstreamStart, mainCheckout } from "./upstream.js";
import { inspectIdleWorktrees, switchIdleWorktree } from "./idle.js";
import { recreateMissingWorktree } from "./recreate.js";
import { expandHome } from "../paths.js";
import { redactSecrets } from "../redact.js";
import { addWorktreeClaim, consumeWorktreeClaim, tryClaimWorktree } from "../state/worktree-claims.js";
import { dropWorkerCheckout } from "../state/worker-checkouts.js";
import { botWorktreeTag } from "../state/bots.js";
import { setWorktreeSkipLfs, skipLfsByPath } from "../state/worktree-options.js";
import { withPreparedWorktree } from "./prepared.js";
import { saveLeftovers } from "./leftovers.js";
import { planBotWorktree, assertSafeToReuseWithDefault, explainBotWorktrees, lookupByPath } from "./plan.js";
import { isPathBusy, listBotWorktrees, parseBotWorktreeDirName, worktreePathDirname } from "./paths.js";
import { pathsEqual, normalizePathNative } from "../fs-paths.js";
import {
  runGit,
  parseWorktreeList,
  gatherWorktreeState,
  gatherBranchTarget,
  hasOriginRemote,
  NO_ORIGIN_NOTE,
  originBranchFromRef,
  probeOriginRefs,
  executeWorktreePlan,
  resolveCommit,
  resolveRepoPath,
  refExists,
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
 * With the project's `upstream` set (lib/state/settings.js), a new branch starts from the upstream's default branch,
 * fetched first. `pr`: the branch (default `pr-<n>`) starts from that pull request's head, fetched from the upstream
 * (else origin). A bot worktree whose folder is gone is never inspected or reused; when it has the requested branch,
 * it is made again there (`recreated`). `keepLeftovers`: what threads left stays, so nothing is
 * reverted and no branch deleted (a worker's checkout, lib/worktree/worker.js).
 */
export async function runWorktreeCommand(
  { botId, worktreeTag = botWorktreeTag(botId), repoPath, branch: requestedBranch, base: requestedBase, pr = null, explainOnly = false, dryRun = false, skipLfs = false, releaseThreadId = null, keepLeftovers = false },
  deps = {},
) {
  // One name for every probe and the plan: `refs/heads/B` and `B` are the same branch.
  let branch = requestedBranch ? String(requestedBranch).replace(/^refs\/heads\//, "") : requestedBranch;
  let base = requestedBase;
  const gitDeps = dryRun ? { ...deps, dryRun: true } : deps;
  const rawRepo = normalizePathNative(resolveRepoPath(expandHome(repoPath)));
  const repo = normalizePathNative(mainCheckout(rawRepo, gitDeps) ?? rawRepo);
  let fetchWarning = null;
  // No `origin` (a local-only repository): nothing to fetch, and the branch is made from the local default branch.
  const remote = hasOriginRemote(repo, gitDeps);
  if (remote && !dryRun) {
    try {
      runGit(["fetch", "origin", "--prune"], repo, gitDeps);
    } catch (e) {
      if (!explainOnly) throw e;
      fetchWarning = `git fetch origin failed, so this uses the refs from the last fetch: ${redactSecrets(e.message)}`;
    }
  }
  // Set on the repository's folder: a worktree of it (`next --branch` passes its finished thread's) finds it there.
  const settings = deps.upstream === undefined ? (deps.readSettings ?? readSettings)() : null;
  const upstream = deps.upstream !== undefined ? deps.upstream : (projectUpstream(repo, settings) ?? projectUpstream(mainCheckout(repo, gitDeps), settings));
  let prHead = null;
  let targetLabel = null;
  if (pr != null && !explainOnly) {
    prHead = dryRun ? checkPullRequestHead(repo, pr, upstream, gitDeps) : fetchPullRequestHead(repo, pr, upstream, gitDeps);
    base = dryRun ? prHead.sha : prHead.ref;
    if (dryRun) targetLabel = `${prHead.from}/pull/${prHead.number}`;
    branch ||= `pr-${pr}`;
  }
  // Read-only probe of origin refs during dryRun so fresh or advanced remote branches match real fetch behaviour.
  let probedOrigin = null;
  if (remote && dryRun && !explainOnly) {
    const baseOriginBranch = base ? originBranchFromRef(base) : null;
    probedOrigin = probeOriginRefs(repo, [branch, baseOriginBranch].filter(Boolean), gitDeps);
    if (!probedOrigin.ok) {
      throw worktreeRefusal(
        "upstream-unreachable",
        `git ls-remote origin failed in ${repo}: ${redactSecrets(probedOrigin.error).slice(0, 300)}`,
        `Check network or remote access to origin in ${repo}, then try again.`,
      );
    }
  }
  // Where a new branch starts when nothing else says: the upstream's default branch, fetched now. Not needed (nor
  // fetched) for a branch origin has, which starts from origin's copy.
  const onOrigin =
    remote && branch
      ? probedOrigin?.ok && probedOrigin.probed.has(`refs/heads/${branch}`)
        ? probedOrigin.refs.has(`refs/heads/${branch}`)
        : refExists(`refs/remotes/origin/${branch}`, repo, gitDeps)
      : false;
  const start = upstream && !base && !prHead && !onOrigin && !explainOnly
    ? (dryRun ? checkUpstreamStart(repo, upstream, gitDeps) : fetchUpstreamStart(repo, upstream, gitDeps))
    : null;
  // With no origin, a project upstream (an explicit setting) still decides where a new branch starts, and `--pr` comes from it.
  const localOnly = !remote && !start && !prHead;
  const exists = deps.existsSync ?? existsSync;
  let allLines = parseWorktreeList(runGit(["worktree", "list", "--porcelain"], repo, gitDeps));
  let botTrees = listBotWorktrees(allLines, repo, worktreeTag);

  const resolveBusy = deps.resolveBusy ?? (() => Promise.resolve({ busyPaths: new Set(), heldPaths: new Set(), releasedPaths: new Set(), threadsChecked: false, pathReasons: new Map(), t3Reachable: true }));
  const { busyPaths, heldPaths, releasedPaths, idleByPath, threadsChecked, pathReasons, t3Reachable, warning } = await resolveBusy(botId, releaseThreadId ? { ...gitDeps, releaseThreadId } : gitDeps);

  // A busy worktree is never reused, so its state is not read (an agent may be working there). After a
  // failed fetch, nothing more goes to the network (a PR head missing here is not fetched).
  // The requested branch's own worktree whose folder is gone (a cleanup removed it), no thread holding it: made again
  // there, so it is resumed as if it had never gone.
  let recreated = null;
  const goneHolder = branch && !explainOnly ? botTrees.find((wt) => wt.branch === `refs/heads/${branch}` && !exists(wt.path)) : null;
  if (goneHolder && !isPathBusy(goneHolder.path, heldPaths)) {
    recreated = recreateMissingWorktree({ worktreePath: goneHolder.path, branch, repo, dryRun }, gitDeps);
    if (!dryRun) {
      allLines = parseWorktreeList(runGit(["worktree", "list", "--porcelain"], repo, gitDeps));
      botTrees = listBotWorktrees(allLines, repo, worktreeTag);
    }
  }
  // A folder that is gone has no state to read: it is never reused (its state stays unknown).
  const candidateTrees = botTrees.filter((wt) => !isPathBusy(wt.path, busyPaths) && exists(wt.path));
  let defaultBranchOverride = null;
  let defaultRefOverride = null;
  let reuseWarning = null;
  if (dryRun && remote && probedOrigin?.ok && probedOrigin.defaultBranch) {
    const advSha = probedOrigin.refs.get(`refs/heads/${probedOrigin.defaultBranch}`) ?? null;
    if (advSha) {
      if (resolveCommit(advSha, repo, gitDeps)) {
        defaultBranchOverride = probedOrigin.defaultBranch;
        defaultRefOverride = advSha;
      } else if (candidateTrees.length) {
        reuseWarning = `origin/${probedOrigin.defaultBranch} (${advSha.slice(0, 12)}) is not fetched locally, so candidate worktree reuse could not be verified against the latest remote default branch.`;
      }
    }
  }
  const { idleVerdicts, otherTrees, verifiedHeads } = await inspectIdleWorktrees(candidateTrees, idleByPath, fetchWarning ? { ...gitDeps, offline: true } : gitDeps);
  const state = gatherWorktreeState(
    repo, otherTrees,
    fetchWarning || !remote || dryRun ? { ...gitDeps, offline: true } : gitDeps,
    { remote, defaultBranchOverride, defaultRefOverride },
  );
  const { defaultBranch, defaultRef, porcelain, unpushedLog, mergedBranches, branchAncestorMerged, squashMerged } = state;
  const inputs = {
    ...state, repoPath: repo, worktreeTag, worktreeLines: allLines, idleVerdicts,
    busyPaths, releasedPaths: keepLeftovers ? null : releasedPaths, pathReasons, skipLfsByPath: skipLfsByPath(botId, deps),
  };
  const worktrees = explainBotWorktrees(inputs);

  const warnings = [fetchWarning, warning, reuseWarning].filter(Boolean);
  const explainPayload = {
    worktrees,
    t3Reachable,
    ...(reuseWarning ? { reuseUnverified: true } : {}),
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
  const liveDefaultBranch = probedOrigin?.ok && probedOrigin.defaultBranch ? probedOrigin.defaultBranch : defaultBranch;
  let branchTarget = gatherBranchTarget(
    repo,
    { branch, base, defaultBranch: liveDefaultBranch, defaultRef, start, remote, worktreeLines: allLines, mayInspect, probedOrigin, dryRun, targetLabel },
    gitDeps,
  );
  // A gone worktree that would be recreated starts clean on disk.
  if (dryRun && recreated?.dryRun && branchTarget.checkedOutAt && pathsEqual(branchTarget.checkedOutAt.path, recreated.path)) {
    branchTarget = { ...branchTarget, checkedOutAt: { ...branchTarget.checkedOutAt, clean: true } };
  }

  const plan = planBotWorktree({
    ...inputs, branch, branchTarget, heldPaths, threadsChecked, skipLfs,
    occupiedIndices: occupiedIndicesOnDisk(repo, worktreeTag),
  });
  if (keepLeftovers) plan.steps = plan.steps.filter((s) => s.cmd !== "branch");

  // A worktree settled threads left is reused whatever is in it (its plan reverts and saves first).
  if (plan.action === "reuse" && !plan.discard && !plan.idle) {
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
      ...(plan.idle ? { reusedIdle: plan.idle } : {}),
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
  // Reading the worktrees' state can take a while: its leftovers are only reverted when it is still released and free.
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

  // Another request of this bot may have planned the same worktree (a free one, or the same next index): only the one
  // that claims it first goes on, and its claim is dropped again if git fails. A resume takes it whatever the claim says.
  const claimed = plan.action !== "resume";
  if (claimed && !(deps.tryClaimWorktree ?? tryClaimWorktree)(botId, { path: plan.path, branch: plan.branch }, Date.now(), deps)) {
    throw held(`${wtPath} was taken by another request while it was being prepared, so nothing changed.`);
  }
  let savedWork = null;
  try {
    if (plan.discard?.dirty) savedWork = await saveLeftovers(wtPath, deps);
    const execute = () => executeWorktreePlan(plan, deps);
    if (plan.idle) await switchIdleWorktree(plan, { botId, resolveBusy: () => resolveBusy(botId, deps), execute, verifiedHeads, skipLfsByPath: inputs.skipLfsByPath }, deps);
    else execute();
  } catch (e) {
    if (claimed) (deps.consumeWorktreeClaim ?? consumeWorktreeClaim)(botId, plan.path, Date.now(), deps);
    throw e;
  }

  const headSha = recordPrepared(botId, plan, deps);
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
    ...(plan.discard ? { reusedDiscarded: plan.discard, ...(savedWork ? { savedWork } : {}) } : {}),
    ...(plan.idle ? { reusedIdle: plan.idle } : {}),
    ...(plan.action === "resume" || localOnly ? { note: [plan.action === "resume" && resumeNote(plan), localOnly && NO_ORIGIN_NOTE].filter(Boolean).join(". ") } : {}),
    ...(localOnly ? { branchedLocally: true } : {}),
    ...(recreated ? { recreated: { from: recreated.from } } : {}),
    ...(prHead ? { pr: { number: prHead.number, from: prHead.from, headSha: prHead.sha } } : {}),
    ...(start ? { upstream: { name: upstream, defaultBranch: start.defaultBranch } } : {}),
    ...explainPayload,
  };
}

/**
 * Notes that the bot has the worktree now, and returns its HEAD. Git already made or switched it: if recording it fails,
 * the error still names it. The claim is written again so its 30 minutes start now, after git (and records a resume's).
 */
function recordPrepared(botId, plan, deps) {
  try {
    (deps.addWorktreeClaim ?? addWorktreeClaim)(botId, { path: plan.path, branch: plan.branch }, Date.now(), deps);
    dropWorkerCheckout(plan.path, deps);
    setWorktreeSkipLfs(botId, plan.path, plan.skipLfs, deps);
    return runGit(["rev-parse", "HEAD"], plan.path, deps).trim();
  } catch (e) {
    throw withPreparedWorktree(e, { path: normalizePathNative(plan.path), branch: plan.branch });
  }
}

function resumeNote(plan) {
  const how = plan.fastForward ? `fast-forwarded to ${plan.base}` : "as it is";
  const lfs = plan.skipLfsIgnored ? "; it has its LFS content, so --skip-lfs changed nothing" : "";
  return `reused this bot's worktree that already has ${plan.branch} checked out, ${how}${lfs}`;
}
