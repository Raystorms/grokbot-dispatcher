import { isDeepStrictEqual } from "node:util";
import { setWorktreeSkipLfs } from "../state/worktree-options.js";
import { isPathBusy } from "./paths.js";
import { currentBranch, gitOperationInProgress, resolveCommit, runGit, worktreeRefusal } from "./git-runner.js";
import { lookupByPath } from "./plan.js";

/** One read per remote across all candidates. A tracking ref can outlive its remote branch. */
function advertisedHeads(path, remote, deps) {
  try {
    const output = runGit(["ls-remote", "--heads", "--", remote], path, deps);
    return new Set(output.split("\n").filter(Boolean).map((line) => line.split("\t")[0]));
  } catch {
    return new Set();
  }
}

function onRemoteBranch(path, head, remotes, deps) {
  if (deps.offline) return false;
  const refs = runGit(["--no-replace-objects", "for-each-ref", `--contains=${head}`, "--format=%(objectname)", "refs/remotes"], path, deps);
  const tips = [head, ...refs.trim().split(/\s+/)];
  for (const remote of runGit(["remote"], path, deps).trim().split(/\s+/).filter(Boolean)) {
    if (!remotes.has(remote)) remotes.set(remote, advertisedHeads(path, remote, deps));
    if (tips.some((tip) => remotes.get(remote).has(tip))) return true;
  }
  return false;
}

function refusal(path, branch, head, deps) {
  if (currentBranch(path, deps) !== branch) return "checkout is not on the idle thread's branch";
  if (!head || resolveCommit("HEAD", path, deps) !== head) return "HEAD changed";
  const operation = gitOperationInProgress(path, deps);
  if (operation) return `${operation} is unfinished in it`;
  if (runGit(["--no-optional-locks", "status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"], path, deps).trim()) {
    return "uncommitted changes";
  }
  return null;
}

/** Idle worktrees never take the merged, squash-merged or discard paths, even when a check fails. */
export async function inspectIdleWorktrees(trees, idleByPath, deps) {
  const idleVerdicts = {};
  const remotes = new Map();
  const verifiedHeads = {};
  const otherTrees = [];
  for (const tree of trees) {
    const group = lookupByPath(idleByPath, tree.path);
    if (!group) {
      otherTrees.push(tree);
      continue;
    }
    const { branch, threadIds } = group;
    const blocker = await group.blocker();
    if (blocker) {
      idleVerdicts[tree.path] = { reusable: false, reason: blocker };
      continue;
    }
    let reason;
    try {
      const head = resolveCommit("HEAD", tree.path, deps);
      reason = tree.branch === `refs/heads/${branch}` ? refusal(tree.path, branch, head, deps) : "branch changed";
      if (!reason && !onRemoteBranch(tree.path, head, remotes, deps)) reason = "HEAD not verified on any remote branch";
      if (!reason) verifiedHeads[tree.path] = head;
    } catch {
      reason = "could not verify the idle worktree";
    }
    idleVerdicts[tree.path] = {
      reusable: !reason, idle: { branch, threadIds },
      reason: reason ? `idle thread: ${reason}` : "idle thread, clean and on a remote branch; keep the branch on reuse",
    };
  }
  return { idleVerdicts, otherTrees, verifiedHeads };
}

/** Recheck after planning and after moving the threads. A failed switch leaves them where they started. */
export async function switchIdleWorktree(plan, { botId, resolveBusy, execute, verifiedHeads, skipLfsByPath }, deps) {
  const { path, idle } = plan;
  const held = (why) => worktreeRefusal("worktree-held", `Cannot reuse ${path}: ${why}.`, "Ask for a worktree again.", { worktreePath: path });
  const check = async (snapshot, at) => {
    const group = lookupByPath(snapshot.idleByPath, at);
    if (group?.branch !== idle.branch || !isDeepStrictEqual(group.threadIds, idle.threadIds)) throw held("its idle threads changed");
    const blocker = await group.blocker();
    if (blocker) throw held(blocker);
    return group;
  };
  const group = await check(await resolveBusy(), path);
  const { target, restore } = await group.move();
  const skipLfs = lookupByPath(skipLfsByPath, path);
  try {
    const after = await resolveBusy();
    await check(after, target);
    if (isPathBusy(path, after.heldPaths)) throw held("another thread took the checkout");
    const reason = refusal(path, idle.branch, lookupByPath(verifiedHeads, path), deps);
    if (reason) throw held(reason);
    if (skipLfs) setWorktreeSkipLfs(botId, target, true, deps);
    execute();
  } catch (error) {
    // A subsequent fast-forward can fail after the switch succeeded. The old thread still needs its new path.
    if (currentBranch(path, deps) === idle.branch) {
      await restore();
      if (skipLfs) setWorktreeSkipLfs(botId, target, false, deps);
    }
    throw error;
  }
}
