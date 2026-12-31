import { randomInt } from "node:crypto";
import { existsSync } from "node:fs";
import { normalizePathForCompare, pathsEqual } from "../../fs-paths.js";
import { sameBot } from "../../text.js";
import { HELD_STATES, readTakeovers } from "../../state/takeover-store.js";
import { patchThread } from "../../state/thread-store.js";
import { recordBackend } from "../default.js";
import { findShellThread } from "../../shell-thread.js";
import { getShellSnapshot } from "./client.js";
import { dispatchSimple } from "./thread-manage.js";
import { newCommandId } from "./ws-rpc.js";
import { worktreeRefusal } from "../../worktree/git-runner.js";

function finished(t) {
  return ["completed", "interrupted"].includes(t.status) && !t.activeRunId && !t.activityRunStatus &&
    !t.pendingRuntimeRequest && !t.pendingBackgroundTasks?.length && !t.blockedOnThreadWait;
}

/** Only a positively identified owner can lend a checkout. An unlogged idle helper belongs to its root. */
export function idleCandidates(bot, records, byId, deps) {
  const logged = new Map(records.map((r) => [r.threadId, r]));
  const takeovers = readTakeovers(deps).threads;
  const own = (t, p) => {
    const rec = logged.get(t.id);
    return rec && recordBackend(rec) === "t3" && sameBot(rec.bot, bot) && rec.state === "active" &&
      rec.branch && rec.branch === t.branch && pathsEqual(rec.worktreePath, p) && pathsEqual(t.worktreePath, p) &&
      finished(t) && !HELD_STATES.has(takeovers[t.id]?.state);
  };
  const groups = new Map();
  return {
    groups,
    add(t, p) {
      let owner = t;
      if (!logged.has(t.id) && t.lineage?.relationshipToParent === "subagent") {
        owner = byId.get(t.lineage.rootThreadId ?? t.lineage.parentThreadId);
        if (!owner || !finished(t) || t.branch !== owner.branch) return false;
      }
      if (!own(owner, p)) return false;
      const key = normalizePathForCompare(p);
      const group = groups.get(key) ?? { path: p, branch: owner.branch, threads: new Map() };
      if (group.branch !== owner.branch) return false;
      group.threads.set(t.id, { path: t.worktreePath, stored: owner === t });
      groups.set(key, group);
      return true;
    },
  };
}

const changed = (p) => worktreeRefusal("worktree-held", `The idle threads on ${p} changed during preparation.`, "Ask for a worktree again.", { worktreePath: p });

/**
 * T3 follows a checkout's branch changes. Move the idle threads first, to a still absent sibling
 * that send can recreate. Keep the bot's naming convention but out of the sequential allocator's way.
 * Changing the path in T3 also detaches the old provider session so it can't keep the old cwd.
 */
export async function moveIdleThreads(group, deps) {
  const { path, branch, threads } = group;
  const target = path.replace(/\d+$/, String(randomInt(1e11, 1e12)));
  if (existsSync(target)) throw changed(path);
  const moved = [];
  const move = async (threadId, from, to) => {
    try {
      await (deps.dispatchSimple ?? dispatchSimple)(deps.token, {
        type: "thread.metadata.update", commandId: newCommandId(), threadId,
        expectedBranch: branch, expectedWorktreePath: from, worktreePath: to,
      }, deps);
    } catch (error) {
      if (!error?.outcomeUnknown) throw error;
      // The request may have reached T3. Only record a move the shell confirms.
      const shell = await (deps.getShellSnapshot ?? getShellSnapshot)(deps.token, deps);
      const actual = findShellThread(shell, threadId);
      if (actual?.worktreePath !== to || actual.branch !== branch) throw error;
    }
  };
  const restore = async () => {
    for (const id of moved.reverse()) {
      const old = threads.get(id);
      await move(id, target, old.path);
      if (old.stored) patchThread(id, { worktreePath: old.path }, deps);
    }
  };
  try {
    for (const [id, old] of threads) {
      await move(id, old.path, target);
      moved.push(id);
      if (old.stored && !patchThread(id, { worktreePath: target }, deps)) throw changed(path);
    }
    return { target, restore };
  } catch (error) {
    await restore();
    throw error;
  }
}
