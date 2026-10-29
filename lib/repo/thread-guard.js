import { realpathSync } from "node:fs";
import path from "node:path";
import { envName, envValue } from "../env.js";
import { readTrackedThreads } from "../state/notify-state-store.js";
import { isRecord, isSessionDone, readSessionRegistry } from "../state/session-registry.js";
import { readThreadLog } from "../state/thread-log.js";
import { pathsEqual } from "../worktree/paths.js";

/**
 * Whether this process runs inside a thread a bot dispatched (its session, or its worktree), so `merge` can refuse:
 * a thread never merges its own work, its lead bot does. Any one of these is enough:
 * - GROKBOT_DISPATCHER_THREAD, which grokbot-dispatcher sets in the sessions it starts where the backend lets it
 *   (a Claude Code session's settings, lib/backend/claude/settings.js);
 * - T3CODE_THREAD_ID (T3 sets it in its threads' shells) naming a thread a bot logged;
 * - CLAUDE_CODE_SESSION_ID (Claude Code sets it in its sessions' shells) naming a session in the session registry;
 * - the working directory is inside a worktree a logged thread was launched into, or the folder of a registered
 *   session that isn't settled, archived or stopped, or inside a bot worktree by its name (`<repo>-wt-<tag>-<n>`, a
 *   linked worktree next to its repository), whoever runs there.
 * A Codex thread runs in a worktree, so the last one covers it.
 */

const realOr = (p) => {
  try {
    return realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
};

/** `dir` is `root` or inside it. */
function within(dir, root) {
  const rel = path.relative(realOr(root), dir);
  return rel === "" || (!!rel && !rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Every bot's logged threads, each with its bot. */
function loggedThreads(deps) {
  const bots = [...new Set(readTrackedThreads(deps).map((t) => t.bot))];
  return bots.flatMap((bot) => readThreadLog(bot, deps).filter((r) => r?.threadId));
}

/** The folder is a linked worktree named like a bot's: `<repo>-wt-<tag>-<n>` next to `<repo>`. */
function botWorktreeByName(dir) {
  for (let d = dir; d !== path.dirname(d); d = path.dirname(d)) {
    const m = /^(.+)-wt-.+-\d+$/.exec(path.basename(d));
    if (m && path.basename(path.dirname(d)) !== "" && existsDir(path.join(path.dirname(d), m[1]))) return d;
  }
  return null;
}

function existsDir(p) {
  try {
    return realpathSync.native(p) !== "";
  } catch {
    return false;
  }
}

/**
 * Why this process counts as inside a dispatched thread, or null.
 * @param {{ env?: object, cwd?: string }} [where]
 * @returns {string | null}
 */
export function insideThread({ env = process.env, cwd = process.cwd() } = {}, deps = {}) {
  const ours = envValue("THREAD", env);
  if (ours) return `${envName("THREAD")} is set: this runs in a dispatched thread (${ours})`;
  const logged = loggedThreads(deps);
  const t3 = env.T3CODE_THREAD_ID;
  if (t3 && logged.some((r) => r.threadId === t3)) return `this runs in T3 thread ${t3}, which a bot dispatched`;
  const sessions = Object.values(readSessionRegistry(deps).sessions).filter(isRecord);
  const cc = env.CLAUDE_CODE_SESSION_ID;
  if (cc && sessions.some((r) => r.sessionId === cc)) return `this runs in Claude Code session ${cc}, which a bot dispatched`;
  const dir = realOr(cwd);
  // A worktree a thread was launched into is a bot's for good; a session's folder (it may be the main checkout) only
  // while the session may still run there.
  const live = sessions.filter((r) => !isSessionDone(r) && r.state !== "stopped");
  const worktrees = [...logged.filter((r) => r.workspace !== "local").map((r) => [r.worktreePath, r.threadId]), ...live.map((r) => [r.worktree, r.threadId])].filter(([p]) => p);
  const hit = worktrees.find(([p]) => within(dir, p) && !pathsEqual(p, path.parse(p).root));
  if (hit) return `the working directory is in thread ${hit[1]}'s worktree`;
  const named = botWorktreeByName(dir);
  if (named) return `the working directory is in a bot worktree (${path.basename(named)})`;
  return null;
}

/** Throws `merge-in-thread` when this runs inside a dispatched thread (insideThread). */
export function assertNotInThread(where, deps = {}) {
  const why = insideThread(where, deps);
  if (!why) return;
  const err = new Error(`merge refuses to run inside a dispatched thread (${why}): a thread never merges its own work; its lead bot runs merge`);
  err.code = "merge-in-thread";
  throw err;
}
