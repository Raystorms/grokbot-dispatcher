import path from "node:path";
import { shellArg } from "./prepared.js";
import { isPathBusy, listBotWorktrees, nextWorktreeIndex, normalizePathNative, pathBusyReason, pathsEqual, worktreeNamePrefix, worktreePathDirname } from "./paths.js";

/**
 * Whether a bot worktree can be reused, and the plan to reuse or create one (git runs in
 * lib/worktree/git-runner.js).
 */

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
  const ref = `refs/heads/${branch}`;
  const entry = entries.find((e) => e.branch === ref);
  if (!entry) return null;
  if (!isPathBusy(entry.path, claimedPaths, pathOptions)) return null;
  if (isPathBusy(entry.path, threadPaths, pathOptions)) return null;
  const log = lookupByPath(unpushedLog, entry.path, pathOptions);
  if (log === undefined || hasUnmergedCommits(log)) return null;
  if (!skipLfs && isSkip(entry)) return null;
  return entry;
}

function branchRefusal(code, message, hint) {
  return Object.assign(new Error(message), { code, hint });
}

/**
 * Throws a coded error when the requested branch already exists in a way this planner cannot use:
 * checked out in another worktree, a local branch with commits of its own, or a branch that exists
 * only on origin. The planner never plans `-b B` (or `switch -c B`) for a B that already exists.
 */
function refuseExistingBranch({
  branch,
  entries,
  worktreeLines,
  checkedOutBranches,
  busyPaths,
  threadPaths,
  localBranchInfo,
  remoteBranchExists,
  defaultRef,
  pathOptions,
}) {
  const ref = `refs/heads/${branch}`;
  const holder = worktreeLines.find((l) => l.branch === ref);
  if (!holder && checkedOutBranches.has(branch)) {
    throw branchRefusal(
      "worktree-branch-checked-out",
      `Branch "${branch}" is already checked out in another worktree.`,
      `Find it with git worktree list and launch with --worktree --worktree-path <path> --branch ${shellArg(branch)}, or ask for a different --branch.`,
    );
  }
  if (holder) {
    const holderPath = normalizePathNative(holder.path);
    if (isPathBusy(holder.path, busyPaths, pathOptions) || isPathBusy(holder.path, threadPaths, pathOptions)) {
      throw branchRefusal(
        "worktree-branch-busy",
        `Branch "${branch}" is checked out in ${holderPath}, which is in use.`,
        `Wait until the thread or claim on ${holderPath} is done, or ask for a different --branch.`,
      );
    }
    const ownWorktree = entries.some((e) => pathsEqual(e.path, holder.path, pathOptions));
    throw branchRefusal(
      "worktree-branch-checked-out",
      `Branch "${branch}" is already checked out in ${holderPath}.`,
      ownWorktree
        ? `To work there, launch with --worktree --worktree-path ${shellArg(holderPath)} --branch ${shellArg(branch)}; otherwise ask for a different --branch.`
        : `${holderPath} is not this bot's worktree: switch it to another branch first, or ask for a different --branch.`,
    );
  }
  if (localBranchInfo && !(localBranchInfo.atDefault || localBranchInfo.merged)) {
    throw branchRefusal(
      "worktree-branch-exists",
      `Local branch "${branch}" already exists and has commits that are not in ${defaultRef}.`,
      `Check it out in a worktree yourself (git worktree add <path> ${branch}) and launch with --worktree --worktree-path <path> --branch ${shellArg(branch)}, or ask for a different --branch.`,
    );
  }
  if (!localBranchInfo && remoteBranchExists) {
    throw branchRefusal(
      "worktree-branch-exists",
      `Branch "${branch}" already exists on origin; it is not rebuilt from ${defaultRef}.`,
      `Check it out in a worktree yourself (git worktree add --track -b ${branch} <path> origin/${branch}) and launch with --worktree --worktree-path <path> --branch ${shellArg(branch)}, or ask for a different --branch.`,
    );
  }
}

/**
 * Plan reuse or create for a bot worktree. Does not execute git — returns steps for the runner.
 * `branch` is the short name (no `refs/heads/`), the same one the caller probed git with.
 * A requested branch that already exists is checked out as it is (no `-b`), or refused with a
 * coded error (`worktree-branch-checked-out`, `worktree-branch-busy`, `worktree-branch-exists`).
 */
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
  remoteBranchExists = false,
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
      branch,
      defaultRef,
      skipLfs: isSkip(resumable),
      steps: [],
    };
  }
  const requested = branch || null;
  if (requested) {
    refuseExistingBranch({
      branch: requested,
      entries,
      worktreeLines,
      checkedOutBranches,
      busyPaths,
      threadPaths,
      localBranchInfo,
      remoteBranchExists,
      defaultRef,
      pathOptions,
    });
  }
  // Past the refusal, an existing local B is at or merged into the default branch: check it out as it is.
  const existingLocal = canReuseExistingLocalBranch({ branchName: requested, checkedOutBranches, localBranchInfo });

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
    const newBranch = requested ?? `feature/bot-${Date.now()}`;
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
        {
          cmd: "switch",
          args: existingLocal ? [newBranch] : ["-c", newBranch, defaultRef],
          cwd: candidate.path,
        },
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
  const newBranch = requested ?? `feature/bot-${Date.now()}`;

  const worktreeArgs = ["add", wtPath];
  let createdBranch = null;
  if (existingLocal) {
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
