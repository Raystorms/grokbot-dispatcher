import { spawnSync } from "node:child_process";
import path from "node:path";

export function runGit(args, cwd, deps = {}) {
  const spawn = deps.spawnSync ?? spawnSync;
  const result = spawn("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status !== 0) {
    const err = (result.stderr || result.stdout || "").trim();
    throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${err.slice(0, 400)}`);
  }
  return result.stdout ?? "";
}

/** True when `branch` is an ancestor of `ref` (accepts merge commits, not only fast-forward). */
export function isGitBranchAncestorOf(branch, ref, cwd, deps = {}) {
  const name = String(branch).replace(/^refs\/heads\//, "");
  if (!name) return false;
  const spawn = deps.spawnSync ?? spawnSync;
  const result = spawn("git", ["merge-base", "--is-ancestor", name, ref], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return result.status === 0;
}

export function parseWorktreeList(output) {
  const lines = output.split("\n").filter(Boolean);
  const entries = [];
  let current = {};
  for (const line of lines) {
    if (line.startsWith("worktree ")) {
      if (current.path) entries.push(current);
      current = { path: line.slice("worktree ".length).trim() };
    } else if (line.startsWith("branch ")) {
      current.branch = line.slice("branch ".length).trim();
    } else if (line === "bare") {
      current.bare = true;
    } else if (line === "detached") {
      current.detached = true;
    }
  }
  if (current.path) entries.push(current);
  return entries;
}

export function readOriginDefaultBranch(repoPath, deps = {}) {
  const ref = runGit(["symbolic-ref", "refs/remotes/origin/HEAD"], repoPath, deps).trim();
  const m = ref.match(/refs\/remotes\/origin\/(.+)$/);
  if (!m) throw new Error(`Could not parse origin/HEAD for ${repoPath}`);
  return m[1];
}

export function gatherWorktreeState(repoPath, botName, botWorktrees, deps = {}) {
  const defaultBranch = readOriginDefaultBranch(repoPath, deps);
  const defaultRef = `origin/${defaultBranch}`;
  const porcelain = {};
  const unpushedLog = {};
  const mergedBranches = {};
  const branchAncestorMerged = {};
  for (const wt of botWorktrees) {
    porcelain[wt.path] = runGit(["status", "--porcelain"], wt.path, deps);
    unpushedLog[wt.path] = runGit(
      ["log", `${defaultRef}..HEAD`, "--oneline"],
      wt.path,
      deps,
    );
    const mergedOut = runGit(["branch", "--merged", defaultRef], wt.path, deps);
    mergedBranches[wt.path] = mergedOut
      .split("\n")
      .map((l) => l.replace(/^\*?\s*/, "").trim())
      .filter(Boolean);
    const br = wt.branch ?? "";
    branchAncestorMerged[wt.path] = isGitBranchAncestorOf(br, defaultRef, wt.path, deps);
  }
  return { defaultBranch, porcelain, unpushedLog, mergedBranches, branchAncestorMerged };
}

export function listCheckedOutBranches(worktreeLines) {
  const names = new Set();
  for (const line of worktreeLines) {
    const br = line.branch;
    if (br?.startsWith("refs/heads/")) {
      names.add(br.slice("refs/heads/".length));
    }
  }
  return names;
}

/**
 * Whether an existing local branch can be checked out into a new worktree (not checked out elsewhere).
 */
export function gatherLocalBranchReuseInfo(repoPath, defaultBranch, branchName, deps = {}) {
  if (!branchName) return null;
  try {
    runGit(["rev-parse", "--verify", `refs/heads/${branchName}`], repoPath, deps);
  } catch {
    return null;
  }
  const defaultRef = `origin/${defaultBranch}`;
  let atDefault = false;
  try {
    const head = runGit(["rev-parse", branchName], repoPath, deps).trim();
    const base = runGit(["rev-parse", defaultRef], repoPath, deps).trim();
    atDefault = head === base;
  } catch {
    atDefault = false;
  }
  let merged = false;
  try {
    const mergedOut = runGit(["branch", "--merged", defaultRef], repoPath, deps);
    const names = mergedOut
      .split("\n")
      .map((l) => l.replace(/^\*?\s*/, "").trim())
      .filter(Boolean);
    merged = names.includes(branchName);
  } catch {
    merged = false;
  }
  return { atDefault, merged };
}

export function executeWorktreePlan(plan, deps = {}) {
  const spawn = deps.spawnSync ?? spawnSync;
  for (const step of plan.steps) {
    if (step.cmd === "fetch") {
      runGit(["fetch", ...step.args], step.cwd, deps);
    } else if (step.cmd === "switch") {
      runGit(["switch", ...step.args], step.cwd, deps);
    } else if (step.cmd === "branch") {
      try {
        runGit(["branch", ...step.args], step.cwd, deps);
      } catch (e) {
        if (!step.optional) throw e;
      }
    } else if (step.cmd === "worktree") {
      const result = spawn("git", ["worktree", ...step.args], {
        cwd: step.cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      if (result.status !== 0) {
        const err = (result.stderr || result.stdout || "").trim();
        if (step.createdBranch) {
          try {
            runGit(["branch", "-d", step.createdBranch], step.cwd, deps);
          } catch (cleanupErr) {
            throw new Error(
              `git worktree add failed in ${step.cwd}: ${err.slice(0, 280)}. Could not remove branch ${step.createdBranch} with git branch -d: ${cleanupErr.message}`,
            );
          }
        }
        const cleaned = step.createdBranch
          ? ` Removed branch ${step.createdBranch} (git branch -d).`
          : "";
        throw new Error(`git worktree add failed in ${step.cwd}: ${err.slice(0, 320)}.${cleaned}`);
      }
    } else {
      throw new Error(`Unknown worktree step ${step.cmd}`);
    }
  }
}

export function resolveRepoPath(repoPath) {
  return path.resolve(repoPath);
}
