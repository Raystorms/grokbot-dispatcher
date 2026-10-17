import path from "node:path";

/**
 * Bot-owned worktree naming: <repoBasename>-wt-<bot>-<n>
 */

export function repoBasename(repoPath) {
  const normalized = String(repoPath).replace(/\\/g, "/").replace(/\/$/, "");
  const base = normalized.split("/").pop() || normalized;
  return base.endsWith(".git") ? base.slice(0, -4) : base;
}

export function worktreeNamePrefix(repoPath, botName) {
  return `${repoBasename(repoPath)}-wt-${botName}-`;
}

export function parseWorktreeIndex(dirName, prefix) {
  if (!dirName.startsWith(prefix)) return null;
  const suffix = dirName.slice(prefix.length);
  if (!/^\d+$/.test(suffix)) return null;
  return Number(suffix);
}

export function listBotWorktrees(worktreeLines, repoPath, botName) {
  const prefix = worktreeNamePrefix(repoPath, botName);
  const parent = path.dirname(path.resolve(repoPath));
  const entries = [];
  for (const line of worktreeLines) {
    const wtPath = line.path;
    const dirName = repoBasename(wtPath);
    const index = parseWorktreeIndex(dirName, prefix);
    if (index === null) continue;
    entries.push({
      index,
      path: wtPath,
      branch: line.branch,
      bare: line.bare,
    });
  }
  entries.sort((a, b) => a.index - b.index);
  return entries;
}

export function nextWorktreeIndex(entries) {
  if (entries.length === 0) return 1;
  return Math.max(...entries.map((e) => e.index)) + 1;
}

export function isWorkingTreeClean(porcelainOutput) {
  return porcelainOutput.trim() === "";
}

export function isBranchFullyMerged({ mergedBranches, branch, defaultRef }) {
  const name = branch.replace(/^refs\/heads\//, "");
  if (mergedBranches.includes(name) || mergedBranches.includes(branch)) return true;
  // Also accept if branch equals default (fresh checkout)
  const def = defaultRef.replace(/^refs\/heads\//, "").replace(/^origin\//, "");
  return name === def;
}

export function hasUnmergedCommits(logOutput) {
  return logOutput.trim() !== "";
}

/**
 * Plan reuse or create for a bot worktree. Does not execute git — returns steps for the runner.
 */
export function planBotWorktree({
  repoPath,
  botName,
  branch,
  worktreeLines,
  porcelain,
  mergedBranches,
  unpushedLog,
  defaultBranch,
  busyPaths,
}) {
  const prefix = worktreeNamePrefix(repoPath, botName);
  const entries = listBotWorktrees(worktreeLines, repoPath, botName);
  const defaultRef = `origin/${defaultBranch}`;

  const free = entries.filter((e) => !busyPaths.has(e.path));

  for (const candidate of free) {
    if (!isWorkingTreeClean(porcelain[candidate.path] ?? "")) {
      continue;
    }
    const br = candidate.branch ?? "";
    if (!isBranchFullyMerged({ mergedBranches: mergedBranches[candidate.path] ?? [], branch: br, defaultRef })) {
      continue;
    }
    if (hasUnmergedCommits(unpushedLog[candidate.path] ?? "")) {
      continue;
    }
    const newBranch = branch ?? `feature/bot-${Date.now()}`;
    return {
      action: "reuse",
      path: candidate.path,
      branch: newBranch,
      oldBranch: br.replace(/^refs\/heads\//, ""),
      defaultRef,
      steps: [
        { cmd: "fetch", args: ["origin", "--prune"], cwd: candidate.path },
        { cmd: "switch", args: ["-c", newBranch, defaultRef], cwd: candidate.path },
        { cmd: "branch", args: ["-d", br.replace(/^refs\/heads\//, "")], cwd: candidate.path, optional: true },
      ],
    };
  }

  const n = nextWorktreeIndex(entries);
  const wtDirName = `${prefix}${n}`;
  const wtPath = path.join(path.dirname(path.resolve(repoPath)), wtDirName);
  const newBranch = branch ?? `feature/bot-${Date.now()}`;
  return {
    action: "create",
    path: wtPath,
    branch: newBranch,
    defaultRef,
    steps: [
      {
        cmd: "worktree",
        args: ["add", wtPath, "-b", newBranch, defaultRef],
        cwd: repoPath,
      },
    ],
  };
}

/**
 * Validate reuse reset preconditions; throw clear errors (never force-clean).
 */
export function assertSafeToReuse({ path: wtPath, porcelain, unpushedLog, mergedBranches, branch }) {
  if (!isWorkingTreeClean(porcelain)) {
    throw new Error(
      `Worktree ${wtPath} has uncommitted changes; stop and ask the user before reusing (git status --porcelain is non-empty).`,
    );
  }
  if (hasUnmergedCommits(unpushedLog)) {
    throw new Error(
      `Worktree ${wtPath} has commits not on origin/default; stop and ask the user before reusing.`,
    );
  }
  if (
    branch &&
    !isBranchFullyMerged({
      mergedBranches,
      branch,
      defaultRef: "origin/main",
    })
  ) {
    // defaultRef checked by caller with real default
  }
}

export function assertSafeToReuseWithDefault({
  wtPath,
  porcelain,
  unpushedLog,
  mergedBranches,
  branch,
  defaultBranch,
}) {
  if (!isWorkingTreeClean(porcelain)) {
    throw new Error(
      `Worktree ${wtPath} has uncommitted changes; stop and ask the user before reusing.`,
    );
  }
  if (hasUnmergedCommits(unpushedLog)) {
    throw new Error(
      `Worktree ${wtPath} has local commits not merged into origin/${defaultBranch}; stop and ask the user.`,
    );
  }
  const branchName = branch.replace(/^refs\/heads\//, "");
  const merged = mergedBranches ?? [];
  if (!merged.includes(branchName) && branchName !== defaultBranch) {
    throw new Error(
      `Worktree ${wtPath} branch "${branchName}" is not merged into origin/${defaultBranch}; stop and ask the user.`,
    );
  }
}
