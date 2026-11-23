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
  originBranchFromRef,
  probeOriginRefs,
  executeWorktreePlan,
  resolveCommit,
  resolveRepoPath,
  refExists,
  relation,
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
  const repo = normalizePathNative(mainCheckout(wt, gitDeps) ?? wt);
  const upstream = deps.upstream !== undefined ? deps.upstream : projectUpstream(repo, (deps.readSettings ?? readSettings)());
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
  const repo = normalizePathNative(mainCheckout(at, gitDeps) ?? at);
  const upstream = deps.upstream !== undefined ? deps.upstream : projectUpstream(repo, (deps.readSettings ?? readSettings)());
  return checkPullRequestHead(repo, pr, upstream, gitDeps);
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
  { botId, worktreeTag = botWorktreeTag(botId), repoPath, branch: requestedBranch, base: requestedBase, pr = null, explainOnly = false, dryRun = false, skipLfs = false, releaseThreadId = null },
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
  const busyDeps = releaseThreadId ? { ...gitDeps, releaseThreadId } : gitDeps;
  const { busyPaths, heldPaths, releasedPaths, threadsChecked, pathReasons, t3Reachable, warning } = await resolveBusy(botId, busyDeps);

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
  const { defaultBranch, defaultRef, porcelain, unpushedLog, mergedBranches, branchAncestorMerged, squashMerged, inProgress } =
    gatherWorktreeState(
      repo,
      candidateTrees,
      fetchWarning || !remote || dryRun ? { ...gitDeps, offline: true } : gitDeps,
      { remote, defaultBranchOverride, defaultRefOverride },
    );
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
