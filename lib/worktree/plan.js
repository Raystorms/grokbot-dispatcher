import path from "node:path";
import { shellArg } from "./prepared.js";
import { worktreeRefusal } from "./git-runner.js";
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

/** The value `map` holds for path `p` (keys compared as paths), or undefined. */
export function lookupByPath(map, p, pathOptions = {}) {
  if (!map) return undefined;
  const key = Object.keys(map).find((k) => pathsEqual(k, p, pathOptions));
  return key === undefined ? undefined : map[key];
}

/**
 * Whether a free worktree can be reused. A clean one whose work is merged always can. One that every
 * T3 thread on it has let go of (`releasedPaths`: settled, archived or deleted) can be too, whatever
 * is left in it: the verdict then has `discard` (`dirty`: uncommitted changes get reverted;
 * `unmergedCommits`: commits not in the default branch, which stay on their branch, or on a
 * `saved/…` branch for a detached HEAD).
 */
export function evaluateWorktreeReuse(input) {
  const { candidate, porcelain, unpushedLog, squashMerged, busyPaths, releasedPaths, pathReasons, pathOptions = {} } = input;
  const wtPath = normalizePathNative(candidate.path);
  const busyReason = pathBusyReason(wtPath, busyPaths, pathReasons, pathOptions);
  if (busyReason) return { reusable: false, path: wtPath, reason: busyReason };
  const verdict = evaluateStrictReuse(input);
  if (verdict.reusable || !releasedPaths || !isPathBusy(candidate.path, releasedPaths, pathOptions)) return verdict;
  const status = lookupByPath(porcelain, candidate.path, pathOptions);
  if (status === undefined) return verdict;
  const dirty = !isWorkingTreeClean(status);
  // A squash-merged branch's commits are outside the default branch, but its change is in it.
  const squash = lookupByPath(squashMerged, candidate.path, pathOptions) ?? null;
  const unmergedCommits = !squash && hasUnmergedCommits(lookupByPath(unpushedLog, candidate.path, pathOptions) ?? "");
  const left = [dirty && "uncommitted changes are reverted", unmergedCommits && "its commits are kept on a branch"].filter(Boolean);
  return {
    reusable: true,
    path: wtPath,
    reason: `every thread on it is settled (${verdict.reason}); ${left.length ? left.join(", ") : "nothing left in it"} on reuse`,
    discard: { dirty, unmergedCommits },
    ...(squash ? { squashMerged: squash } : {}),
  };
}

function evaluateStrictReuse({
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

  const status = porcelain[porcelainKey];
  if (status === undefined) {
    return { reusable: false, path: wtPath, reason: "state unknown (git status was not read)" };
  }
  if (!isWorkingTreeClean(status)) {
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
  // A detached HEAD has no branch to be merged: the check below (no commits outside the default
  // branch) is the whole test, so a worktree left on a merged commit can be reused.
  if (
    br !== "" &&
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
  worktreeTag,
  worktreeLines,
  porcelain,
  mergedBranches,
  branchAncestorMerged,
  squashMerged,
  unpushedLog,
  defaultBranch,
  busyPaths,
  releasedPaths,
  pathReasons,
  skipLfsByPath,
  pathOptions = {},
}) {
  const entries = listBotWorktrees(worktreeLines, repoPath, worktreeTag, pathOptions);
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
      releasedPaths,
      pathReasons,
      pathOptions,
    }),
    ...(lookupByPath(skipLfsByPath, candidate.path, pathOptions) ? { skipLfs: true } : {}),
  }));
}

/**
 * Whether the requested branch, as it is now, is brought to its target: only by fast-forward, and
 * only in a clean tree. A branch that already contains the target is kept as it is. One that has
 * diverged is kept as it is (`baseIgnoredReason`) unless `--base` was given, which refuses.
 * Nothing is ever reset, rebased or discarded.
 * @returns {{ fastForward: boolean, baseIgnoredReason?: string }}
 */
export function decideFastForward(branchTarget, { clean = true, worktreePath = null } = {}) {
  const { branch, relation: rel, target, explicitBase } = branchTarget;
  const at = worktreePath ? { worktreePath } : {};
  if (rel === "behind") {
    if (clean !== true) {
      throw worktreeRefusal(
        "worktree-dirty",
        `${worktreePath} has uncommitted changes and branch "${branch}" there is behind ${target}, so it is not fast-forwarded.`,
        `Commit or stash the changes in ${worktreePath} and ask again, or launch into it as it is with --worktree --worktree-path ${shellArg(worktreePath)} --branch ${shellArg(branch)}. Nothing was changed.`,
        at,
      );
    }
    return { fastForward: true };
  }
  if (rel === "diverged") {
    if (explicitBase) {
      throw worktreeRefusal(
        "worktree-not-fast-forward",
        `Branch "${branch}" and ${target} each have commits the other lacks, so ${branch} can't be fast-forwarded to it (it is never reset or rebased).`,
        `Leave out --base to use ${branch} as it is, merge or rebase it yourself, or ask for a different --branch.`,
        at,
      );
    }
    return {
      fastForward: false,
      baseIgnoredReason: `branch "${branch}" has commits that are not in ${target}, and ${target} has moved on; it was kept as it is (never reset or rebased)`,
    };
  }
  return { fastForward: false };
}

/**
 * The decision for a requested branch, before any worktree is picked. A branch checked out in this
 * bot's own worktree is resumed there (fast-forwarded when it is behind and the tree is clean),
 * whatever its claim says; one checked out anywhere else, or in a worktree a thread holds, is
 * refused. Otherwise the branch is checked out as it is (`existing`), made to track
 * `origin/<branch>` (`track`), or made from the target (`new`); `-b` is never planned for a branch
 * that exists.
 * @returns {{ resume: { path, skipLfs, fastForward, baseIgnoredReason? } } | { checkout: { mode: "existing"|"track"|"new", fastForward, baseIgnoredReason? } }}
 */
export function planRequestedBranch({ branchTarget, entries, heldPaths, threadsChecked, pathReasons, skipLfs, isSkip, pathOptions = {} }) {
  const { branch, checkedOutAt, localSha, remoteSha } = branchTarget;
  if (!checkedOutAt) {
    const mode = localSha ? "existing" : remoteSha ? "track" : "new";
    return { checkout: { mode, ...decideFastForward(branchTarget) } };
  }
  const holderPath = normalizePathNative(checkedOutAt.path);
  const at = { worktreePath: holderPath };
  const own = entries.find((e) => pathsEqual(e.path, checkedOutAt.path, pathOptions));
  if (!own) {
    throw worktreeRefusal(
      "worktree-branch-checked-out",
      `Branch "${branch}" is already checked out in ${holderPath}, which is not this bot's worktree.`,
      `Switch ${holderPath} to another branch first, or ask for a different --branch.`,
      at,
    );
  }
  if (isPathBusy(own.path, heldPaths, pathOptions)) {
    const heldBy = pathBusyReason(own.path, heldPaths, pathReasons, pathOptions);
    throw worktreeRefusal(
      "worktree-branch-busy",
      `Branch "${branch}" is checked out in ${holderPath}, which is in use (${heldBy}).`,
      `Wait until the thread on ${holderPath} is settled, archived or deleted, or ask for a different --branch.`,
      at,
    );
  }
  // Resuming hands the tree over as it is, so every thread on it must be known, not only the logged ones.
  if (!threadsChecked) {
    throw worktreeRefusal(
      "worktree-branch-busy",
      `Branch "${branch}" is checked out in ${holderPath}, and whether a thread is working there could not be checked.`,
      `Ask again once the threads can be read, or ask for a different --branch.`,
      at,
    );
  }
  if (isSkip(own) && !skipLfs) {
    throw worktreeRefusal(
      "worktree-branch-checked-out",
      `Branch "${branch}" is checked out in ${holderPath}, which was prepared with --skip-lfs (its LFS files are pointer files).`,
      `Ask again with --skip-lfs to use it, or ask for a different --branch.`,
      at,
    );
  }
  return {
    resume: { path: holderPath, skipLfs: isSkip(own), ...decideFastForward(branchTarget, { clean: checkedOutAt.clean, worktreePath: holderPath }) },
  };
}

/** The target when the caller gathered none: the default branch, and a requested branch that exists nowhere. */
function defaultBranchTarget(branch, defaultRef) {
  return {
    branch: branch || null,
    target: defaultRef,
    targetSha: defaultRef,
    explicitBase: false,
    localSha: null,
    remoteRef: null,
    remoteSha: null,
    relation: null,
    checkedOutAt: null,
  };
}

/** What a plan reports about the branch's base (the `worktree` output fields). */
function baseFields(branchTarget, decision) {
  return {
    base: branchTarget.target,
    baseSha: branchTarget.targetSha,
    fastForward: decision.fastForward,
    ...(decision.baseIgnoredReason ? { baseIgnoredReason: decision.baseIgnoredReason } : {}),
  };
}

/**
 * Plan reuse or create for a bot worktree. Does not execute git — returns steps for the runner.
 * `branch` is the short name (no `refs/heads/`), the same one `branchTarget` was gathered for
 * (git-runner.js `gatherBranchTarget`; without it the branch is taken to exist nowhere and new
 * branches start at `origin/<default>`). A requested branch goes through `planRequestedBranch`
 * first. New branches never track anything except `origin/<branch>`. `heldPaths`: worktrees a
 * thread holds (busy.js); `busyPaths` adds this bot's claims; `threadsChecked`: every thread was
 * read, so a worktree missing from `heldPaths` is really free (needed to resume one).
 */
export function planBotWorktree({
  repoPath,
  worktreeTag,
  branch,
  branchTarget,
  worktreeLines,
  porcelain,
  mergedBranches,
  branchAncestorMerged,
  squashMerged,
  unpushedLog,
  defaultBranch,
  busyPaths,
  releasedPaths,
  heldPaths = new Set(),
  threadsChecked = false,
  pathReasons,
  occupiedIndices = [],
  skipLfs = false,
  skipLfsByPath = {},
  pathOptions = {},
}) {
  const prefix = worktreeNamePrefix(repoPath, worktreeTag);
  const entries = listBotWorktrees(worktreeLines, repoPath, worktreeTag, pathOptions);
  const defaultRef = `origin/${defaultBranch}`;
  const requested = branch || null;
  const bt = branchTarget ?? defaultBranchTarget(requested, defaultRef);

  // Skip-LFS worktrees hold pointer files, so a normal request never reuses one. A skip-LFS
  // request prefers them, then takes a normal worktree (which stays skip-LFS from then on).
  const isSkip = (e) => Boolean(lookupByPath(skipLfsByPath, e.path, pathOptions));

  let checkout = { mode: "new", fastForward: false };
  if (requested) {
    const decided = planRequestedBranch({ branchTarget: bt, entries, heldPaths, threadsChecked, pathReasons, skipLfs, isSkip, pathOptions });
    if (decided.resume) {
      const { path: wtPath, skipLfs: wtSkipLfs, ...decision } = decided.resume;
      return {
        action: "resume",
        path: wtPath,
        branch: requested,
        defaultRef,
        skipLfs: wtSkipLfs,
        ...(skipLfs && !wtSkipLfs ? { skipLfsIgnored: true } : {}),
        ...baseFields(bt, decision),
        steps: decision.fastForward ? [{ cmd: "merge", args: ["--ff-only", bt.targetSha], cwd: wtPath, branch: requested }] : [],
      };
    }
    checkout = decided.checkout;
  }
  const newBranch = requested ?? `feature/bot-${Date.now()}`;
  const fastForwardAt = (cwd) =>
    checkout.fastForward ? [{ cmd: "merge", args: ["--ff-only", bt.targetSha], cwd, branch: newBranch }] : [];

  const free = entries
    .filter((e) => !isPathBusy(e.path, busyPaths, pathOptions))
    .filter((e) => skipLfs || !isSkip(e))
    .sort((a, b) => (skipLfs ? Number(isSkip(b)) - Number(isSkip(a)) : 0));

  // A clean, merged worktree first; one left by settled threads (its leftovers discarded) only after.
  const verdicts = free.map((candidate) => ({
    candidate,
    verdict: evaluateWorktreeReuse({
      candidate,
      porcelain,
      mergedBranches,
      branchAncestorMerged,
      squashMerged,
      unpushedLog,
      defaultBranch,
      busyPaths,
      releasedPaths,
      pathReasons,
      pathOptions,
    }),
  }));
  const pick =
    verdicts.find((v) => v.verdict.reusable && !v.verdict.discard) ?? verdicts.find((v) => v.verdict.reusable);
  if (pick) {
    const { candidate, verdict } = pick;
    const oldBranch = (candidate.branch ?? "").replace(/^refs\/heads\//, "");
    const switchArgs = {
      existing: [newBranch],
      track: ["--track", "-c", newBranch, `refs/remotes/origin/${newBranch}`],
      new: ["--no-track", "-c", newBranch, bt.targetSha],
    }[checkout.mode];
    const discard = verdict.discard;
    // A folder name may hold characters a ref can't (spaces, `~`, `^`, `:`): those become `-`.
    const folder = path
      .basename(normalizePathNative(candidate.path).replace(/[\\/]+$/, ""))
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .replace(/\.{2,}/g, ".")
      .replace(/^[.-]+|[.]+$/g, "");
    return {
      action: "reuse",
      path: normalizePathNative(candidate.path),
      branch: newBranch,
      oldBranch,
      defaultRef,
      skipLfs,
      ...(verdict.squashMerged ? { squashMerged: verdict.squashMerged } : {}),
      ...(discard ? { discard } : {}),
      ...baseFields(bt, checkout),
      steps: [
        // Settled threads left it: keep commits a detached HEAD would lose on the switch, then revert
        // what was never committed.
        // The save comes first: if it fails, nothing has been reverted yet.
        ...(discard?.unmergedCommits && !oldBranch ? [{ cmd: "save-detached", prefix: `saved/${folder || "worktree"}-`, cwd: candidate.path }] : []),
        ...(discard?.dirty ? [{ cmd: "discard", cwd: candidate.path }] : []),
        { cmd: "switch", args: switchArgs, cwd: candidate.path },
        ...fastForwardAt(candidate.path),
        // `branch -d` only asks that a branch be merged into its upstream, so a pushed but unmerged
        // branch would go: one with commits outside the default branch is never deleted.
        ...(oldBranch && !discard?.unmergedCommits ? [{ cmd: "branch", args: ["-d", oldBranch], cwd: candidate.path, optional: true }] : []),
      ],
    };
  }

  const n = nextWorktreeIndex(entries, occupiedIndices);
  const wtDirName = `${prefix}${n}`;
  const parentDir = worktreePathDirname(repoPath);
  const sep = parentDir.includes("\\") ? "\\" : path.sep;
  const wtPath = normalizePathNative(`${parentDir}${sep}${wtDirName}`);
  const worktreeArgs = {
    existing: ["add", wtPath, newBranch],
    track: ["add", "--track", "-b", newBranch, wtPath, `refs/remotes/origin/${newBranch}`],
    new: ["add", "--no-track", "-b", newBranch, wtPath, bt.targetSha],
  }[checkout.mode];

  return {
    action: "create",
    path: wtPath,
    branch: newBranch,
    defaultRef,
    skipLfs,
    ...baseFields(bt, checkout),
    steps: [
      {
        cmd: "worktree",
        args: worktreeArgs,
        cwd: repoPath,
        createdBranch: checkout.mode === "existing" ? null : newBranch,
        // The commit `add -b` makes the branch at (cleanup after a failed add checks it).
        ...(checkout.mode === "existing" ? {} : { startSha: checkout.mode === "track" ? bt.remoteSha : bt.targetSha }),
      },
      ...fastForwardAt(wtPath),
    ],
  };
}

/**
 * Checked again right before a free worktree is switched (never force-cleaned). A value missing for
 * the path counts as unknown, which refuses.
 */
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
  if (porcelain === undefined || !isWorkingTreeClean(porcelain)) {
    throw new Error(
      `Worktree ${displayPath} has uncommitted changes; stop and ask the user before reusing.`,
    );
  }
  // A squash-merged branch's commits are not ancestors of the default branch, but its change is.
  if (squashMerged) return;
  if (unpushedLog === undefined || hasUnmergedCommits(unpushedLog)) {
    throw new Error(
      `Worktree ${displayPath} has local commits not merged into origin/${defaultBranch}; stop and ask the user.`,
    );
  }
  const branchName = branch.replace(/^refs\/heads\//, "");
  // A detached HEAD has no branch: no commits outside the default branch (checked above) is the test.
  if (branchName === "") return;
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
