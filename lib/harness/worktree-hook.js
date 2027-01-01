import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";
import { checkoutAt } from "./checkout.js";
import { readEvent } from "./input.js";
import { logHarness } from "./log.js";
import { readJsonSafe } from "../json-store.js";
import { isInside, pathsEqual } from "../fs-paths.js";
import { listWorkerCheckouts, markWorkerCheckout } from "../state/worker-checkouts.js";

/**
 * Claude Code's WorktreeCreate and WorktreeRemove hooks. A hook on the first replaces its own `git worktree add`, so a
 * subagent with `isolation: "worktree"`, `claude --worktree` and EnterWorktree get a checkout from the dispatcher's pool
 * (lib/worktree/worker.js). The second marks it free: without a hook Claude Code would remove the folder by force.
 */

/** Claude Code's `worktree.baseRef`: `head` starts at the session's HEAD, else (its default) at the remote's default branch. */
function startsAtHead(root, env) {
  const files = [path.join(root, ".claude", "settings.local.json"), path.join(root, ".claude", "settings.json"), path.join(env.CLAUDE_CONFIG_DIR ?? path.join(homedir(), ".claude"), "settings.json")];
  return files.map((f) => readJsonSafe(f)?.worktree?.baseRef).find(Boolean) === "head";
}

/** Copies the ignored files `.worktreeinclude` names (a local .env) that the checkout doesn't have; one it has stays. */
function copyIncluded(from, to) {
  const list = path.join(from, ".worktreeinclude");
  if (!existsSync(list)) return;
  const git = (args, input) => spawnSync("git", args, { cwd: from, encoding: "utf8", input, windowsHide: true, maxBuffer: 64 * 1024 * 1024 }).stdout ?? "";
  const named = git(["ls-files", "-z", "--others", "--ignored", `--exclude-from=${list}`]);
  const ignored = named && git(["check-ignore", "-z", "--stdin"], named);
  for (const file of ignored.split("\0").filter(Boolean)) {
    const target = path.join(to, file);
    if (existsSync(target)) continue;
    mkdirSync(path.dirname(target), { recursive: true });
    copyFileSync(path.join(from, file), target);
  }
}

/**
 * The checkout for a WorktreeCreate event: its path. Throws when there is none to be had; the caller then makes a plain
 * worktree (bin/harness-hook.mjs).
 * @param {{ env?: object, prepare?: Function }} [deps] (tests)
 */
export async function createWorktree(input, { env = process.env, prepare } = {}) {
  const event = readEvent("claude", input);
  const checkout = checkoutAt(event.cwd);
  if (!checkout) throw new Error(`${event.cwd} is in no git repository`);
  const get = prepare ?? (await import("../worktree/worker.js")).prepareWorkerCheckout;
  const hasOrigin = existsSync(path.join(checkout.commonDir, "refs", "remotes", "origin", "HEAD"));
  let got;
  try {
    got = await get({
      repoPath: checkout.root,
      branch: `worktree-${event.name}`,
      base: hasOrigin && !startsAtHead(checkout.root, env) ? "origin/HEAD" : "HEAD",
      sessionId: event.sessionId,
      // A subagent's worktree is named after it.
      agentId: /^agent-(.+)$/.exec(event.name)?.[1] ?? null,
      cwd: event.cwd,
    });
  } catch (e) {
    // The name was used before (`claude --worktree <name>` again): Claude Code opens the worktree it has.
    const has = e.code === "worktree-branch-checked-out" && e.worktreePath;
    if (!has || pathsEqual(has, checkout.main ?? checkout.root)) throw e;
    return has;
  }
  try {
    copyIncluded(checkout.main ?? checkout.root, got.path);
  } catch (e) {
    logHarness("error", { what: ".worktreeinclude", error: e.message });
  }
  return got.path;
}

/**
 * A WorktreeRemove event. One from the pool is free again and nothing in it is deleted, so its caches are there for the
 * next one; the event may come after someone else got it, and then says nothing of them. One of Claude Code's own, in `.claude/worktrees/` (made before the hooks, or when the pool couldn't be used),
 * is removed as it would be without them, but never by force: git keeps one with changes.
 */
export function releaseWorktree(input) {
  const { worktreePath, sessionId, agentId } = readEvent("claude", input);
  if (!worktreePath) return;
  const there = (c) => pathsEqual(c.path, worktreePath);
  if (listWorkerCheckouts().some(there)) {
    markWorkerCheckout((c) => there(c) && c.sessionId === sessionId && (c.agentId ?? "") === agentId, { done: true });
    return;
  }
  const main = checkoutAt(worktreePath)?.main;
  if (!main || !isInside(worktreePath, path.join(main, ".claude", "worktrees")) || pathsEqual(worktreePath, main)) return;
  const removed = spawnSync("git", ["worktree", "remove", worktreePath], { cwd: main, encoding: "utf8", windowsHide: true });
  if (removed.status !== 0) logHarness("kept", { what: "a worktree git would not remove", error: removed.stderr?.trim() });
}
