import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { listProcessesPosix, readCwdTable } from "./jobs/list-processes-posix.js";

const execFileAsync = promisify(execFile);

/**
 * One whole-machine scan (every process's working directory, from `/proc` or `lsof`; `claude agents` on the Claude
 * Code backend) serves every worktree stall check for this long: a watcher restart checks many threads at once, and each would
 * otherwise list the whole machine again.
 */
export const WORKTREE_SCAN_TTL_MS = 30_000;

/**
 * `fn` called at most once per `ttlMs`: callers within that time (and while it runs) share its promise. A failed
 * call is not kept, so the next caller tries again.
 * @template T
 * @param {() => Promise<T>} fn
 * @param {{ ttlMs?: number, now?: () => number }} [opts]
 * @returns {() => Promise<T>}
 */
export function sharedCall(fn, { ttlMs = WORKTREE_SCAN_TTL_MS, now = Date.now } = {}) {
  let at = -Infinity;
  let promise = null;
  return () => {
    if (promise && now() - at < ttlMs) return promise;
    at = now();
    const p = Promise.resolve().then(fn);
    promise = p;
    p.catch(() => {
      if (promise === p) promise = null;
    });
    return p;
  };
}

/** The process table every backend's stall checks share (one process scan per WORKTREE_SCAN_TTL_MS). */
const sharedCwdTable = sharedCall(() => readCwdTable());

/**
 * A backend's `events.worktreeSignals`: whether the thread's worktree has uncommitted changes and, only when it has
 * (a stall needs both, lib/watcher/core/stall-worktree.js), which processes run inside it. Null on Windows, without
 * a worktree, or when git or the process scan can't tell.
 * @param {object} [deps]
 * @param {typeof execFileAsync} [deps.exec] runs git and ps (tests count the calls)
 * @param {() => Promise<Map<number, string> | null>} [deps.cwdTable] the shared process table
 * @param {(processes: object[]) => Promise<object[]>} [deps.filter] drops the backend's own processes
 * @param {string} [deps.platform]
 * @returns {(thread: { worktreePath?: string }) => Promise<{ dirty: boolean, processes: object[] } | null>}
 */
export function createWorktreeSignals(deps = {}) {
  const exec = deps.exec ?? execFileAsync;
  const platform = deps.platform ?? process.platform;
  const cwdTable = deps.cwdTable ?? sharedCwdTable;
  return async (thread) => {
    const wt = thread?.worktreePath;
    if (!wt || platform === "win32") return null;
    const dirty = await exec("git", ["-C", wt, "status", "--porcelain"], { timeout: 10_000, maxBuffer: 64 * 1024 })
      .then(({ stdout }) => stdout.trim().length > 0)
      .catch(() => null);
    if (dirty === null) return null;
    if (!dirty) return { dirty, processes: [] };
    // The process scan failed: can't tell (null), so the check is not kept as clean and a restart tries again.
    const processes = await listProcessesPosix(wt, { exec, platform, cwdTable });
    if (!processes) return null;
    return { dirty, processes: processes.length && deps.filter ? await deps.filter(processes) : processes };
  };
}
