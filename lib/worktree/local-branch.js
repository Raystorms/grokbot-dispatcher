import { assertReadyToFastForward, currentBranch, gatherBranchTarget, parseWorktreeList, readOriginDefaultBranch, runGit, worktreeRefusal } from "./git-runner.js";
import { getShellSnapshot, getThreadSnapshot } from "../backend/t3/client.js";
import { isThreadBlockingWorktreeReuse } from "./busy.js";
import { decideFastForward, isWorkingTreeClean } from "./plan.js";
import { shellArg } from "./prepared.js";
import { normalizePathNative } from "./paths.js";

const NON_BUSY_SHELL_STATUSES = new Set(["idle", "settled", "archived", "deleted"]);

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
 * Refuse branch switch when any thread on this project still has an active turn (shared root checkout).
 */
export async function assertNoActiveTurnOnProject(token, projectId, deps = {}) {
  const getShell = deps.getShellSnapshot ?? getShellSnapshot;
  const shell = deps.shell ?? await getShell(token, deps);
  const threads = (shell.threads ?? []).filter((t) => t.projectId === projectId);
  const getDetail = deps.getThreadSnapshot ?? getThreadSnapshot;

  for (const shellThread of threads) {
    const shellStatus = String(shellThread.status ?? "").toLowerCase();
    if (NON_BUSY_SHELL_STATUSES.has(shellStatus)) continue;

    let detail = deps.detailById?.[shellThread.id];
    if (detail === undefined) {
      detail = await getDetail(token, shellThread.id, deps);
    }
    const verdict = isThreadBlockingWorktreeReuse({ shellThread, detail });
    if (verdict.busy) {
      throw new Error(
        `Project has thread ${shellThread.id} with an active turn (${verdict.reason}); cannot switch branches for launch.`,
      );
    }
  }
}

/**
 * Before launch in local mode: fetch origin, then put the project checkout on `branchName` (see
 * planLocalBranchCheckout); `base` is the explicit target (`--base`). Caller must pass
 * token/projectId to guard against active turns on the shared checkout.
 * @returns {Promise<{ branch, defaultBranch, defaultRef, base, baseSha, headSha, fastForwarded, baseIgnored?, baseIgnoredReason? }>}
 */
export async function prepareLocalBranchForLaunch(
  { repoPath, branchName, base, token, projectId },
  deps = {},
) {
  if (!branchName) {
    throw new Error("prepareLocalBranchForLaunch requires branchName");
  }
  if (!repoPath) {
    throw new Error("Project has no workspaceRoot; cannot use --branch in local mode");
  }

  assertCleanProjectCheckout(repoPath, deps);
  if (token && projectId) {
    await assertNoActiveTurnOnProject(token, projectId, deps);
  }

  runGit(["fetch", "origin"], repoPath, deps);
  const defaultBranch = readOriginDefaultBranch(repoPath, deps);
  const worktreeLines = parseWorktreeList(runGit(["worktree", "list", "--porcelain"], repoPath, deps));
  const branchTarget = gatherBranchTarget(repoPath, { branch: branchName, base, defaultBranch, worktreeLines }, deps);
  const plan = planLocalBranchCheckout(branchTarget, currentBranch(repoPath, deps), repoPath);
  executeLocalBranchPlan(plan, repoPath, deps);
  return {
    branch: plan.branch,
    defaultBranch,
    defaultRef: `origin/${defaultBranch}`,
    base: branchTarget.target,
    baseSha: branchTarget.targetSha,
    headSha: runGit(["rev-parse", "HEAD"], repoPath, deps).trim(),
    fastForwarded: plan.fastForward,
    ...(plan.baseIgnoredReason ? { baseIgnored: true, baseIgnoredReason: plan.baseIgnoredReason } : {}),
  };
}
