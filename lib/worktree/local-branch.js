import { redactSecrets } from "../redact.js";
import { assertReadyToFastForward, currentBranch, gatherBranchTarget, hasOriginRemote, NO_ORIGIN_NOTE, originBranchFromRef, parseWorktreeList, probeOriginRefs, readOriginDefaultBranch, runGit, worktreeRefusal } from "./git-runner.js";
import { decideFastForward, isWorkingTreeClean } from "./plan.js";
import { shellArg } from "./prepared.js";
import { normalizePathNative } from "../fs-paths.js";

/**
 * Git steps to land on the requested branch in an existing project checkout (cwd injected at
 * execute), from `gatherBranchTarget`: stay on it when it is checked out there already, check out
 * an existing local branch, track `origin/<branch>`, or make it from the target with no upstream;
 * then fast-forward it to the target when it is behind (the checkout is clean: checked first). A
 * branch checked out in another worktree is refused (`worktree-branch-checked-out`).
 * @param {object} branchTarget gatherBranchTarget's result
 * @param {string|null} current the branch checked out in the project checkout now
 * @param {string} [repoPath] the project checkout (named by a refusal)
 */
export function planLocalBranchCheckout(branchTarget, current, repoPath = null) {
  const { branch, checkedOutAt, localSha, remoteSha, targetSha } = branchTarget;
  const decision = decideFastForward(branchTarget, { worktreePath: repoPath ? normalizePathNative(repoPath) : null });
  const steps = [];
  if (current === branch) {
    // Already there.
  } else if (checkedOutAt) {
    const holderPath = normalizePathNative(checkedOutAt.path);
    throw worktreeRefusal(
      "worktree-branch-checked-out",
      `Branch "${branch}" is already checked out in ${holderPath}, so the project checkout can't switch to it.`,
      `Launch with --worktree --worktree-path ${shellArg(holderPath)} --branch ${shellArg(branch)} to work there, or switch ${holderPath} to another branch first.`,
      { worktreePath: holderPath },
    );
  } else if (localSha) {
    steps.push({ cmd: "switch", args: [branch] });
  } else if (remoteSha) {
    steps.push({ cmd: "switch", args: ["--track", "-c", branch, `refs/remotes/origin/${branch}`] });
  } else {
    steps.push({ cmd: "switch", args: ["--no-track", "-c", branch, targetSha] });
  }
  if (decision.fastForward) steps.push({ cmd: "merge", args: ["--ff-only", targetSha], branch });
  return { branch, steps, ...decision };
}

export function executeLocalBranchPlan(plan, repoPath, deps = {}) {
  for (const step of plan.steps) {
    if (step.cmd === "switch") {
      runGit(["switch", ...step.args], repoPath, deps);
    } else if (step.cmd === "merge") {
      // The checkout was clean when the plan was made; something may have changed it since (during the fetch).
      assertReadyToFastForward(repoPath, step.branch, deps);
      runGit(["merge", ...step.args], repoPath, deps);
    } else {
      throw new Error(`Unknown local branch step ${step.cmd}`);
    }
  }
}

export function assertCleanProjectCheckout(repoPath, deps = {}) {
  const displayPath = normalizePathNative(repoPath);
  const porcelain = runGit(["--no-optional-locks", "status", "--porcelain"], repoPath, deps);
  if (!isWorkingTreeClean(porcelain)) {
    throw new Error(
      `Project checkout ${displayPath} has uncommitted changes; cannot switch branches for launch.`,
    );
  }
}

/**
 * Before launch in local mode: fetch origin, then put the project checkout on `branchName` (see
 * planLocalBranchCheckout); `base` is the explicit target (`--base`). Caller must pass
 * token/projectId to guard against active turns on the shared checkout. A repository with no `origin`
 * remote fetches nothing: a branch that exists locally is switched to as it is, a new one starts at
 * `base`, else the checkout's HEAD (`branchedLocally`, with a `note`).
 * @returns {Promise<{ branch, defaultBranch, defaultRef, base, baseSha, headSha, fastForwarded, baseIgnored?, baseIgnoredReason?, branchedLocally?, note? }>}
 */
export async function prepareLocalBranchForLaunch(
  { repoPath, branchName, base, token, projectId, dryRun = false },
  deps = {},
) {
  if (!branchName) {
    throw new Error("prepareLocalBranchForLaunch requires branchName");
  }
  if (!repoPath) {
    throw new Error("Project has no workspaceRoot; cannot use --branch in local mode");
  }

  const gitDeps = dryRun ? { ...deps, dryRun: true } : deps;
  assertCleanProjectCheckout(repoPath, gitDeps);
  if (token && projectId && deps.assertNoActiveTurn) {
    await deps.assertNoActiveTurn(token, projectId, gitDeps);
  }

  const remote = hasOriginRemote(repoPath, gitDeps);
  let probedOrigin = null;
  if (remote) {
    if (dryRun) {
      const baseOriginBranch = base ? originBranchFromRef(base) : null;
      probedOrigin = probeOriginRefs(repoPath, [branchName, baseOriginBranch].filter(Boolean), gitDeps);
      if (!probedOrigin.ok) {
        throw worktreeRefusal(
          "upstream-unreachable",
          `git ls-remote origin failed in ${repoPath}: ${redactSecrets(probedOrigin.error).slice(0, 300)}`,
          `Check network or remote access to origin in ${repoPath}, then try again.`,
        );
      }
    } else {
      runGit(["fetch", "origin"], repoPath, gitDeps);
    }
  }
  const defaultBranch = remote ? (probedOrigin?.ok && probedOrigin.defaultBranch ? probedOrigin.defaultBranch : readOriginDefaultBranch(repoPath, gitDeps)) : null;
  const worktreeLines = parseWorktreeList(runGit(["worktree", "list", "--porcelain"], repoPath, gitDeps));
  const branchTarget = gatherBranchTarget(repoPath, { branch: branchName, base, defaultBranch, remote, worktreeLines, probedOrigin, dryRun }, gitDeps);
  const plan = planLocalBranchCheckout(branchTarget, currentBranch(repoPath, gitDeps), repoPath);
  if (!dryRun) executeLocalBranchPlan(plan, repoPath, gitDeps);
  const headSha = dryRun
    ? (plan.fastForward ? branchTarget.targetSha : (branchTarget.localSha ?? branchTarget.remoteSha ?? branchTarget.targetSha))
    : runGit(["rev-parse", "HEAD"], repoPath, gitDeps).trim();
  return {
    branch: plan.branch,
    defaultBranch,
    defaultRef: remote ? `origin/${defaultBranch}` : null,
    base: branchTarget.target,
    baseSha: branchTarget.targetSha,
    headSha,
    fastForwarded: plan.fastForward,
    ...(plan.baseIgnoredReason ? { baseIgnored: true, baseIgnoredReason: plan.baseIgnoredReason } : {}),
    ...(remote ? {} : { branchedLocally: true, note: NO_ORIGIN_NOTE }),
  };
}
