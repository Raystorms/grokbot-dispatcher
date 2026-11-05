import { realpathSync } from "node:fs";
import path from "node:path";
import { envName, envValue } from "../env.js";
import { isRecord, isSessionDone, readSessionRegistry, sessionHoldsWorktree } from "../state/session-registry.js";
import { listThreads } from "../state/thread-store.js";
import { pathsEqual } from "../worktree/paths.js";
import { openThreadWorker } from "../backend/index.js";
import { recordBackend } from "../backend/default.js";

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
 *
 * A thread that let go of its worktree no longer owns it: a Settled record in the thread store (settled, or found
 * archived or deleted in its backend), and, for `assertNotInThread`, an Active T3 thread T3 already settled, archived
 * or deleted. A bot worktree every logged thread on it let go of doesn't count by its name either. Only the record is
 * released: no worktree or branch is touched.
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

/** Every bot's threads in the thread store, Active and Settled, each with its bot. */
function loggedThreads(deps) {
  return listThreads({}, deps);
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

/** The logged threads (any bot's, any state) whose worktree holds `dir`, a filesystem root never counting. */
function worktreeRecordsAt(dir, logged) {
  return logged.filter((r) => r.workspace !== "local" && r.worktreePath && within(dir, r.worktreePath) && !pathsEqual(r.worktreePath, path.parse(r.worktreePath).root));
}

/**
 * Why this process counts as inside a dispatched thread, or null. `deps.released`: thread ids whose backend says they
 * let go (assertNotInThread asks it).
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
  // Let go: what the backend said (assertNotInThread), and a CLI session its own registry marks settled or archived
  // with no turn running and no approval waiting (its thread store record moves to Settled only when the watcher gets
  // to it).
  const released = new Set(deps.released ?? []);
  for (const r of sessions) if (isSessionDone(r) && !sessionHoldsWorktree(r)) released.add(r.threadId);
  // A worktree a thread was launched into is the thread's until it lets go of it (settled, archived or deleted); a
  // session's folder (it may be the main checkout) only while the session may still run there.
  const owners = worktreeRecordsAt(dir, logged);
  const holding = owners.find((r) => r.state !== "settled" && !released.has(r.threadId));
  if (holding) return `the working directory is in thread ${holding.threadId}'s worktree`;
  // Settled or archived mid-turn still runs there (sessionHoldsWorktree).
  const live = sessions.filter(sessionHoldsWorktree);
  const hit = live.find((r) => r.worktree && within(dir, r.worktree) && !pathsEqual(r.worktree, path.parse(r.worktree).root));
  if (hit) return `the working directory is in thread ${hit.threadId}'s worktree`;
  // Named like a bot's, but every thread logged on it has let go: released, not a thread's any more.
  if (owners.length) return null;
  const named = botWorktreeByName(dir);
  if (named) return `the working directory is in a bot worktree (${path.basename(named)})`;
  return null;
}

/**
 * The Active T3 threads whose worktree holds the working directory that T3 says have let go of it: deleted
 * (`threads.get` finds none), or settled or archived with no run going and nothing waiting (`holdsWorktree: false`,
 * T3's worktreeHoldVerdict). One T3 can't be asked about, or that says nothing about it, still holds.
 */
async function releasedByBackend({ cwd = process.cwd() } = {}, deps = {}) {
  const dir = realOr(cwd);
  const active = worktreeRecordsAt(dir, loggedThreads(deps)).filter((r) => r.state !== "settled" && recordBackend(r) === "t3");
  const released = new Set();
  for (const rec of active) {
    try {
      const { worker, threadId } = await (deps.openThreadWorker ?? openThreadWorker)(rec.threadId, { bot: rec.bot });
      await worker.connect();
      const t = await worker.threads.get(threadId);
      if (!t || t.holdsWorktree === false) released.add(rec.threadId);
    } catch {
      /* not shown to have let go: it still holds */
    }
  }
  return released;
}

/**
 * Throws `merge-in-thread` when this runs inside a dispatched thread (insideThread). Only when the working directory
 * is in a T3 thread's worktree is T3 asked whether that thread has let go of it meanwhile.
 */
export async function assertNotInThread(where, deps = {}) {
  let why = insideThread(where, deps);
  if (why && /'s worktree$/.test(why)) {
    const released = await releasedByBackend(where, deps);
    if (released.size) why = insideThread(where, { ...deps, released });
  }
  if (!why) return;
  const err = new Error(`merge refuses to run inside a dispatched thread (${why}): a thread never merges its own work; its lead bot runs merge`);
  err.code = "merge-in-thread";
  throw err;
}
