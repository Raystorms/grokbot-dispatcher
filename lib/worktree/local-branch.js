import { runGit, readOriginDefaultBranch } from "./git-runner.js";
import { getShellSnapshot, getThreadSnapshot } from "../backend/t3/client.js";
import { isThreadBlockingWorktreeReuse } from "./busy.js";
import { isWorkingTreeClean } from "./plan.js";
import { normalizePathNative } from "./paths.js";

const NON_BUSY_SHELL_STATUSES = new Set(["idle", "settled", "archived", "deleted"]);

export function gitRefExists(ref, repoPath, deps = {}) {
  try {
    runGit(["rev-parse", "--verify", ref], repoPath, deps);
    return true;
  } catch {
    return false;
  }
}

/**
 * Git steps to land on `branchName` in an existing project checkout (cwd injected at execute).
 */
export function planLocalBranchCheckout({ branchName, defaultBranch, hasLocalBranch, hasRemoteBranch }) {
  const defaultRef = `origin/${defaultBranch}`;
  const steps = [{ cmd: "fetch", args: ["origin"] }];
  if (hasLocalBranch || hasRemoteBranch) {
    steps.push({ cmd: "switch", args: [branchName] });
  } else {
    steps.push({ cmd: "switch", args: ["-c", branchName, defaultRef] });
  }
  return { branch: branchName, defaultRef, steps };
}

export function executeLocalBranchPlan(plan, repoPath, deps = {}) {
  for (const step of plan.steps) {
    if (step.cmd === "fetch") {
      runGit(["fetch", ...step.args], repoPath, deps);
    } else if (step.cmd === "switch") {
      runGit(["switch", ...step.args], repoPath, deps);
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
 * Before launch in local mode: fetch origin, checkout existing branch or create from origin/HEAD.
 * Caller must pass token/projectId to guard against active turns on the shared checkout.
 */
export async function prepareLocalBranchForLaunch(
  { repoPath, branchName, token, projectId },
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
  const hasLocalBranch = gitRefExists(`refs/heads/${branchName}`, repoPath, deps);
  const hasRemoteBranch = gitRefExists(`refs/remotes/origin/${branchName}`, repoPath, deps);
  const plan = planLocalBranchCheckout({
    branchName,
    defaultBranch,
    hasLocalBranch,
    hasRemoteBranch,
  });
  // fetch already ran; skip duplicate fetch in plan
  const switchSteps = plan.steps.filter((s) => s.cmd === "switch");
  executeLocalBranchPlan({ ...plan, steps: switchSteps }, repoPath, deps);
  return { branch: plan.branch, defaultBranch, defaultRef: plan.defaultRef };
}
