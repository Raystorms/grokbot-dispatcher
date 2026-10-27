import { realpathSync } from "node:fs";
import path from "node:path";

/**
 * Bot-owned worktree naming: <repoBasename>-wt-<bot>-<n>
 */

/** OS-native path for CLI output and on-disk logs (backslashes on Windows). */
export function normalizePathNative(p) {
  if (p == null || p === "") return "";
  let normalized = path.normalize(String(p));
  if (process.platform === "win32") {
    normalized = normalized.replace(/\//g, "\\");
  }
  return normalized;
}

export function isCaseInsensitivePaths(pathOptions = {}) {
  if (pathOptions.caseInsensitive != null) return Boolean(pathOptions.caseInsensitive);
  return process.platform === "win32";
}

/**
 * The path with symlinks resolved, as git reports it (macOS: /var is /private/var). A part that does
 * not exist yet keeps its name under the nearest existing ancestor. Windows paths are left as they are.
 */
function resolveSymlinks(p) {
  if (process.platform === "win32") return p;
  const parts = [];
  let cur = p;
  for (;;) {
    try {
      return path.join(realpathSync.native(cur), ...parts);
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return p;
      parts.unshift(path.basename(cur));
      cur = parent;
    }
  }
}

/** Normalize path for comparison (slashes, symlinks resolved off Windows, optional lowercase on Windows). */
export function normalizePathForCompare(p, pathOptions = {}) {
  const real = path.isAbsolute(String(p)) ? resolveSymlinks(String(p)) : String(p);
  const normalized = real.replace(/\\/g, "/").replace(/\/$/, "");
  return isCaseInsensitivePaths(pathOptions) ? normalized.toLowerCase() : normalized;
}

export function pathsEqual(a, b, pathOptions = {}) {
  return normalizePathForCompare(a, pathOptions) === normalizePathForCompare(b, pathOptions);
}

/** Dirname that treats \\ and / like Windows paths (for git-reported paths in tests on Unix). */
export function worktreePathDirname(p) {
  const normalized = String(p).replace(/\\/g, "/").replace(/\/$/, "");
  const idx = normalized.lastIndexOf("/");
  if (idx <= 0) return normalized;
  return normalized.slice(0, idx);
}

export function repoBasename(repoPath) {
  const normalized = String(repoPath).replace(/\\/g, "/").replace(/\/$/, "");
  const base = normalized.split("/").pop() || normalized;
  return base.endsWith(".git") ? base.slice(0, -4) : base;
}

export function worktreeNamePrefix(repoPath, botName) {
  return `${repoBasename(repoPath)}-wt-${botName}-`;
}

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Parse index from a worktree directory name for this repo/bot (case-insensitive on Windows).
 */
export function parseBotWorktreeDirName(dirName, repoPath, botName, pathOptions = {}) {
  const repoBase = repoBasename(repoPath);
  const flags = isCaseInsensitivePaths(pathOptions) ? "i" : "";
  const re = new RegExp(`^${escapeRegex(repoBase)}-wt-${escapeRegex(botName)}-(\\d+)$`, flags);
  const m = String(dirName).match(re);
  if (!m) return null;
  return Number(m[1]);
}

export function parseWorktreeIndex(dirName, prefix, pathOptions = {}) {
  const ci = isCaseInsensitivePaths(pathOptions);
  const dirCmp = ci ? String(dirName).toLowerCase() : String(dirName);
  const prefixCmp = ci ? String(prefix).toLowerCase() : String(prefix);
  if (!dirCmp.startsWith(prefixCmp)) return null;
  const suffix = String(dirName).slice(prefix.length);
  if (!/^\d+$/.test(suffix)) return null;
  return Number(suffix);
}

export function listBotWorktrees(worktreeLines, repoPath, botName, pathOptions = {}) {
  const parent = normalizePathForCompare(worktreePathDirname(repoPath), pathOptions);
  const entries = [];
  for (const line of worktreeLines) {
    const wtPath = line.path;
    if (normalizePathForCompare(worktreePathDirname(wtPath), pathOptions) !== parent) continue;
    const dirName = repoBasename(wtPath);
    const index = parseBotWorktreeDirName(dirName, repoPath, botName, pathOptions);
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

export function nextWorktreeIndex(entries, additionalIndices = []) {
  const used = new Set(entries.map((e) => e.index));
  for (const n of additionalIndices) {
    if (n != null && Number.isFinite(n)) used.add(n);
  }
  let n = 1;
  while (used.has(n)) n++;
  return n;
}

export function isPathBusy(wtPath, busyPaths, pathOptions = {}) {
  const native = normalizePathNative(wtPath);
  if (busyPaths.has(native)) return true;
  if (busyPaths.has(wtPath)) return true;
  const norm = normalizePathForCompare(wtPath, pathOptions);
  for (const p of busyPaths) {
    if (normalizePathForCompare(p, pathOptions) === norm) return true;
  }
  return false;
}

export function pathBusyReason(wtPath, busyPaths, pathReasons, pathOptions = {}) {
  const native = normalizePathNative(wtPath);
  if (pathReasons?.has(native)) return pathReasons.get(native);
  for (const p of busyPaths) {
    if (pathsEqual(p, native, pathOptions) || pathsEqual(p, wtPath, pathOptions)) {
      return pathReasons?.get(p) ?? "worktree path is busy";
    }
  }
  return null;
}

export function isWorkingTreeClean(porcelainOutput) {
  return porcelainOutput.trim() === "";
}

export function isBranchFullyMerged({ mergedBranches, branch, defaultRef, ancestorMerged }) {
  if (ancestorMerged === true) return true;
  const name = branch.replace(/^refs\/heads\//, "");
  if (mergedBranches.includes(name) || mergedBranches.includes(branch)) return true;
  // Also accept if branch equals default (fresh checkout)
  const def = defaultRef.replace(/^refs\/heads\//, "").replace(/^origin\//, "");
  return name === def;
}

export function hasUnmergedCommits(logOutput) {
  return logOutput.trim() !== "";
}

export function canReuseExistingLocalBranch({
  branchName,
  checkedOutBranches,
  localBranchInfo,
}) {
  if (!branchName || !localBranchInfo) return false;
  if (checkedOutBranches.has(branchName)) return false;
  return localBranchInfo.atDefault || localBranchInfo.merged;
}

/**
 * Plan reuse or create for a bot worktree. Does not execute git — returns steps for the runner.
 */
function lookupByPath(map, p, pathOptions) {
  if (!map) return undefined;
  const key = Object.keys(map).find((k) => pathsEqual(k, p, pathOptions));
  return key === undefined ? undefined : map[key];
}

export function evaluateWorktreeReuse({
  candidate,
  porcelain,
  mergedBranches,
  branchAncestorMerged,
  squashMerged,
  unpushedLog,
  defaultBranch,
  busyPaths,
  pathReasons,
  pathOptions = {},
}) {
  const defaultRef = `origin/${defaultBranch}`;
  const wtPath = normalizePathNative(candidate.path);
  const busyReason = pathBusyReason(wtPath, busyPaths, pathReasons, pathOptions);
  if (busyReason) {
    return { reusable: false, path: wtPath, reason: busyReason };
  }

  const porcelainKey =
    Object.keys(porcelain).find((k) => pathsEqual(k, candidate.path, pathOptions)) ??
    candidate.path;
  const mergedKey =
    Object.keys(mergedBranches).find((k) => pathsEqual(k, candidate.path, pathOptions)) ??
    candidate.path;
  const unpushedKey =
    Object.keys(unpushedLog).find((k) => pathsEqual(k, candidate.path, pathOptions)) ??
    candidate.path;
  const ancestorKey =
    branchAncestorMerged &&
    (Object.keys(branchAncestorMerged).find((k) => pathsEqual(k, candidate.path, pathOptions)) ??
      candidate.path);

  if (!isWorkingTreeClean(porcelain[porcelainKey] ?? "")) {
    return { reusable: false, path: wtPath, reason: "uncommitted changes (git status --porcelain)" };
  }

  const br = candidate.branch ?? "";
  // Squash-merged: its PR merged at this HEAD, or its upstream was deleted after merging.
  const squash = lookupByPath(squashMerged, candidate.path, pathOptions) ?? null;
  if (squash) {
    const how = squash.via === "pull-request" ? `PR #${squash.pr?.number} merged` : "upstream deleted after merge";
    return {
      reusable: true,
      path: wtPath,
      reason: `clean and squash-merged (${how}); available for reuse`,
      squashMerged: squash,
    };
  }
  if (
    !isBranchFullyMerged({
      mergedBranches: mergedBranches[mergedKey] ?? [],
      branch: br,
      defaultRef,
      ancestorMerged: branchAncestorMerged?.[ancestorKey],
    })
  ) {
    const branchName = br.replace(/^refs\/heads\//, "");
    return {
      reusable: false,
      path: wtPath,
      reason: `branch "${branchName}" not merged into ${defaultRef}`,
    };
  }

  if (hasUnmergedCommits(unpushedLog[unpushedKey] ?? "")) {
    return {
      reusable: false,
      path: wtPath,
      reason: `commits on HEAD not in ${defaultRef}`,
    };
  }

  return { reusable: true, path: wtPath, reason: "clean and merged; available for reuse" };
}

export function explainBotWorktrees({
  repoPath,
  botName,
  worktreeLines,
  porcelain,
  mergedBranches,
  branchAncestorMerged,
  squashMerged,
  unpushedLog,
  defaultBranch,
  busyPaths,
  pathReasons,
  skipLfsByPath,
  pathOptions = {},
}) {
  const entries = listBotWorktrees(worktreeLines, repoPath, botName, pathOptions);
  return entries.map((candidate) => ({
    index: candidate.index,
    branch: (candidate.branch ?? "").replace(/^refs\/heads\//, ""),
    ...evaluateWorktreeReuse({
      candidate,
      porcelain,
      mergedBranches,
      branchAncestorMerged,
      squashMerged,
      unpushedLog,
      defaultBranch,
      busyPaths,
      pathReasons,
      pathOptions,
    }),
    ...(lookupByPath(skipLfsByPath, candidate.path, pathOptions) ? { skipLfs: true } : {}),
  }));
}

/**
 * The bot's own worktree that already has `branch` checked out and that a repeated request (e.g.
 * the retry of a launch that failed after grokbot-dispatcher prepared it) may take as it is. Only when: no
 * commits beyond `origin/<default>`, no T3 thread points at it (T3's thread list was read), and
 * the only thing holding it is this bot's own claim. Uncommitted changes don't count: a fresh
 * checkout can already show tracked files as modified (binaries committed outside LFS).
 * Nothing is cleaned, reset or removed.
 */
export function findResumableWorktree({
  entries,
  branch,
  unpushedLog,
  claimedPaths,
  threadPaths,
  threadsChecked,
  skipLfs,
  isSkip,
  pathOptions = {},
}) {
  if (!branch || !threadsChecked) return null;
  const ref = `refs/heads/${String(branch).replace(/^refs\/heads\//, "")}`;
  const entry = entries.find((e) => e.branch === ref);
  if (!entry) return null;
  if (!isPathBusy(entry.path, claimedPaths, pathOptions)) return null;
  if (isPathBusy(entry.path, threadPaths, pathOptions)) return null;
  const log = lookupByPath(unpushedLog, entry.path, pathOptions);
  if (log === undefined || hasUnmergedCommits(log)) return null;
  if (!skipLfs && isSkip(entry)) return null;
  return entry;
}

export function planBotWorktree({
  repoPath,
  botName,
  branch,
  worktreeLines,
  porcelain,
  mergedBranches,
  branchAncestorMerged,
  squashMerged,
  unpushedLog,
  defaultBranch,
  busyPaths,
  pathReasons,
  occupiedIndices = [],
  checkedOutBranches = new Set(),
  localBranchInfo = null,
  skipLfs = false,
  skipLfsByPath = {},
  claimedPaths = new Set(),
  threadPaths = new Set(),
  threadsChecked = false,
  pathOptions = {},
}) {
  const prefix = worktreeNamePrefix(repoPath, botName);
  const entries = listBotWorktrees(worktreeLines, repoPath, botName, pathOptions);
  const defaultRef = `origin/${defaultBranch}`;

  // Skip-LFS worktrees hold pointer files, so a normal request never reuses one. A skip-LFS
  // request prefers them, then takes a normal worktree (which stays skip-LFS from then on).
  const isSkip = (e) => Boolean(lookupByPath(skipLfsByPath, e.path, pathOptions));

  const resumable = findResumableWorktree({
    entries,
    branch,
    unpushedLog,
    claimedPaths,
    threadPaths,
    threadsChecked,
    skipLfs,
    isSkip,
    pathOptions,
  });
  if (resumable) {
    return {
      action: "resume",
      path: normalizePathNative(resumable.path),
      branch: String(branch).replace(/^refs\/heads\//, ""),
      defaultRef,
      skipLfs: isSkip(resumable),
      steps: [],
    };
  }
  const free = entries
    .filter((e) => !isPathBusy(e.path, busyPaths, pathOptions))
    .filter((e) => skipLfs || !isSkip(e))
    .sort((a, b) => (skipLfs ? Number(isSkip(b)) - Number(isSkip(a)) : 0));

  for (const candidate of free) {
    const verdict = evaluateWorktreeReuse({
      candidate,
      porcelain,
      mergedBranches,
      branchAncestorMerged,
      squashMerged,
      unpushedLog,
      defaultBranch,
      busyPaths,
      pathReasons,
      pathOptions,
    });
    if (!verdict.reusable) continue;

    const br = candidate.branch ?? "";
    const newBranch = branch ?? `feature/bot-${Date.now()}`;
    return {
      action: "reuse",
      path: normalizePathNative(candidate.path),
      branch: newBranch,
      oldBranch: br.replace(/^refs\/heads\//, ""),
      defaultRef,
      skipLfs,
      ...(verdict.squashMerged ? { squashMerged: verdict.squashMerged } : {}),
      steps: [
        { cmd: "fetch", args: ["origin", "--prune"], cwd: candidate.path },
        { cmd: "switch", args: ["-c", newBranch, defaultRef], cwd: candidate.path },
        {
          cmd: "branch",
          args: ["-d", br.replace(/^refs\/heads\//, "")],
          cwd: candidate.path,
          optional: true,
        },
      ],
    };
  }

  const n = nextWorktreeIndex(entries, occupiedIndices);
  const wtDirName = `${prefix}${n}`;
  const parentDir = worktreePathDirname(repoPath);
  const sep = parentDir.includes("\\") ? "\\" : path.sep;
  const wtPath = normalizePathNative(`${parentDir}${sep}${wtDirName}`);
  const newBranch = branch ?? `feature/bot-${Date.now()}`;

  const reuseBranch = canReuseExistingLocalBranch({
    branchName: newBranch,
    checkedOutBranches,
    localBranchInfo,
  });

  const worktreeArgs = ["add", wtPath];
  let createdBranch = null;
  if (reuseBranch) {
    worktreeArgs.push(newBranch);
  } else {
    worktreeArgs.push("-b", newBranch, defaultRef);
    createdBranch = newBranch;
  }

  return {
    action: "create",
    path: wtPath,
    branch: newBranch,
    defaultRef,
    skipLfs,
    steps: [
      {
        cmd: "worktree",
        args: worktreeArgs,
        cwd: repoPath,
        createdBranch,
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
  branchAncestorMerged,
  squashMerged,
  branch,
  defaultBranch,
}) {
  const displayPath = normalizePathNative(wtPath);
  if (!isWorkingTreeClean(porcelain)) {
    throw new Error(
      `Worktree ${displayPath} has uncommitted changes; stop and ask the user before reusing.`,
    );
  }
  // A squash-merged branch's commits are not ancestors of the default branch, but its change is.
  if (squashMerged) return;
  if (hasUnmergedCommits(unpushedLog)) {
    throw new Error(
      `Worktree ${displayPath} has local commits not merged into origin/${defaultBranch}; stop and ask the user.`,
    );
  }
  const branchName = branch.replace(/^refs\/heads\//, "");
  const merged = mergedBranches ?? [];
  if (
    !branchAncestorMerged &&
    !merged.includes(branchName) &&
    branchName !== defaultBranch
  ) {
    throw new Error(
      `Worktree ${displayPath} branch "${branchName}" is not merged into origin/${defaultBranch}; stop and ask the user.`,
    );
  }
}
