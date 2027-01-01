import path from "node:path";
import { isInside, realpathOr } from "../fs-paths.js";
import { botWorktreeTag, readBots } from "../state/bots.js";
import { readSessionRegistry } from "../state/session-registry.js";
import { getThread, listThreads } from "../state/thread-store.js";
import { WORKER_POOL, listWorkerCheckouts } from "../state/worker-checkouts.js";
import { parseBotWorktreeDirName, repoBasename } from "./paths.js";

/**
 * Whose worktrees a worker's checkout comes from: the bot its parent works for, so it reuses the ones that bot's launches
 * warmed up. A session no bot started has the pool of its own, `<repo>-wt-worker-<n>`.
 */

/**
 * The bot behind the process at `cwd`, or WORKER_POOL: from the thread it runs in, the Claude Code session, the worker
 * checkout or thread worktree its folder is in (a delegated task runs in its parent's), or that worktree's name.
 */
export function poolOf({ env, cwd, main }, deps = {}) {
  const thread = env.T3CODE_THREAD_ID ? getThread(env.T3CODE_THREAD_ID, deps) : null;
  if (thread?.bot) return thread.bot;
  const session = env.CLAUDE_CODE_SESSION_ID;
  const registered = session && Object.values(readSessionRegistry(deps).sessions).find((r) => r?.sessionId === session);
  if (registered?.bot) return registered.bot;
  const dir = realpathOr(cwd);
  const worker = listWorkerCheckouts(deps).findLast((c) => c.bot && isInside(dir, c.path));
  if (worker) return worker.bot;
  const holder = listThreads({}, deps).filter((r) => r.bot && r.worktreePath && isInside(dir, r.worktreePath)).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))[0];
  if (holder) return holder.bot;
  const top = path.relative(path.dirname(realpathOr(main)), dir).split(path.sep)[0];
  const named = top && top !== repoBasename(main) && Object.keys(readBots(deps)).find((id) => parseBotWorktreeDirName(top, main, botWorktreeTag(id, deps)) !== null);
  return named || WORKER_POOL;
}
