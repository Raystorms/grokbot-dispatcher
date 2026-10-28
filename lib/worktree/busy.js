import { getShellSnapshot } from "../backend/t3/client.js";
import { readThreadLog } from "../thread-log.js";
import { claimedWorktreePaths } from "../worktree-claims.js";
import { findActiveRun } from "../backend/t3/thread-control.js";
import { projectionFromDetail } from "../backend/t3/thread-wait.js";
import { normalizePathNative } from "./paths.js";

const NON_BUSY_SHELL_STATUSES = new Set(["idle", "settled", "archived", "deleted"]);
const ACTIVE_RUN_STATUSES = new Set(["preparing", "starting", "running", "waiting", "queued"]);

/**
 * Whether a thread has an active turn (guards switching branches in a shared project checkout).
 * Worktree reuse uses the stricter worktreeHoldVerdict.
 * @param {object} params
 * @param {object} [params.shellThread] entry from GET /shell threads list
 * @param {object} [params.detail] GET /threads/:id body
 */
export function isThreadBlockingWorktreeReuse({ shellThread, detail }) {
  const shellStatus = String(shellThread?.status ?? "").toLowerCase();
  if (shellStatus && NON_BUSY_SHELL_STATUSES.has(shellStatus)) {
    return { busy: false, reason: `thread shell status is ${shellThread.status}` };
  }
  if (shellStatus === "deleted") {
    return { busy: false, reason: "thread deleted in shell" };
  }

  const projection = projectionFromDetail(detail);
  const active = findActiveRun(projection);
  if (active && ACTIVE_RUN_STATUSES.has(active.status)) {
    return { busy: true, reason: `thread has active run (${active.status})` };
  }

  const pending = (projection?.runtimeRequests ?? []).filter((r) => r.status === "pending");
  if (pending.length > 0) {
    const kind = pending[0].kind ?? "request";
    return { busy: true, reason: `thread awaiting ${kind}` };
  }

  if (hasQueuedOutboundWork(projection)) {
    return { busy: true, reason: "thread has queued work" };
  }

  if (shellStatus) {
    return { busy: false, reason: `thread shell status is ${shellThread.status}` };
  }

  return { busy: false, reason: "thread idle" };
}

function hasQueuedOutboundWork(projection) {
  const runs = projection?.runs ?? [];
  if (runs.some((r) => r.status === "queued")) return true;
  const messages = projection?.messages ?? [];
  return messages.some((m) => {
    const s = String(m?.status ?? m?.dispatchStatus ?? "").toLowerCase();
    return s === "queued" || s === "pending_dispatch";
  });
}

/**
 * Whether a thread keeps its worktree. A thread that is not settled keeps it even when idle, so a
 * follow-up still sees the same code; only settled, archived or deleted threads release it.
 * @param {object} shellThread entry from GET /shell (threads or archivedThreads)
 */
export function worktreeHoldVerdict(shellThread) {
  if (!shellThread || shellThread.deletedAt != null) return { holds: false, reason: "thread deleted" };
  const status = String(shellThread.status ?? "").toLowerCase();
  if (shellThread.activeRunId != null || ACTIVE_RUN_STATUSES.has(status)) {
    return { holds: true, reason: `thread ${shellThread.id} has an active run (${shellThread.status})` };
  }
  if (shellThread.pendingRuntimeRequest?.id) {
    return { holds: true, reason: `thread ${shellThread.id} is waiting on ${shellThread.pendingRuntimeRequest.kind === "user_input" ? "a question" : "an approval"}` };
  }
  if (shellThread.archivedAt != null) return { holds: false, reason: "thread archived" };
  if (shellThread.settledAt != null || shellThread.settledOverride === "settled") {
    return { holds: false, reason: "thread settled" };
  }
  return { holds: true, reason: `thread ${shellThread.id} is not settled (${shellThread.status ?? "idle"})` };
}

/**
 * Resolve worktree paths that must not be reused (claims + threads that are not settled,
 * archived or deleted). Every T3 thread pointing at the path counts, not only this bot's.
 * Also returns what holds each path, for the idempotent retry of a failed launch:
 * `claimedPaths` (this bot's active claims) and `threadPaths` (every path a T3 thread points at,
 * in any state, plus this bot's logged ones when T3 can't be asked). `threadsChecked` is true only
 * when T3's thread list was read, so `threadPaths` is complete.
 * @returns {Promise<{ busyPaths: Set<string>, pathReasons: Map<string, string>, claimedPaths: Set<string>, threadPaths: Set<string>, threadsChecked: boolean, t3Reachable: boolean, warning?: string }>}
 */
export async function resolveBusyWorktreePaths(botName, deps = {}) {
  const busyPaths = new Set();
  const pathReasons = new Map();
  const claimedPaths = new Set();
  const threadPaths = new Set();
  let t3Reachable = true;
  let warning;

  const nowMs = deps.nowMs ?? Date.now();
  for (const p of claimedWorktreePaths(botName, nowMs, deps)) {
    const native = normalizePathNative(p);
    busyPaths.add(native);
    claimedPaths.add(native);
    pathReasons.set(native, "active 30-minute worktree claim");
  }

  const records = readThreadLog(botName, deps).filter((t) => t.worktreePath && t.threadId);
  const markLoggedBusy = (reason) => {
    for (const rec of records) {
      const native = normalizePathNative(rec.worktreePath);
      threadPaths.add(native);
      if (busyPaths.has(native)) continue;
      busyPaths.add(native);
      pathReasons.set(native, reason);
    }
  };

  const token = deps.token;
  if (!token) {
    if (records.length > 0) {
      t3Reachable = false;
      warning = "T3 token not available; treating all logged worktree threads as busy (conservative).";
      markLoggedBusy("logged thread (no T3 token to verify it is settled)");
    }
    return { busyPaths, pathReasons, claimedPaths, threadPaths, threadsChecked: false, t3Reachable, warning };
  }

  let shell = deps.shell;
  if (!shell) {
    try {
      const getShell = deps.getShellSnapshot ?? getShellSnapshot;
      shell = await getShell(token, deps);
    } catch (e) {
      t3Reachable = false;
      warning = `Could not reach T3 shell API (${e?.message ?? e}); treating logged worktree threads as busy.`;
      markLoggedBusy("logged thread (T3 unreachable)");
      return { busyPaths, pathReasons, claimedPaths, threadPaths, threadsChecked: false, t3Reachable, warning };
    }
  }

  const allThreads = [...(shell.threads ?? []), ...(shell.archivedThreads ?? [])];
  const byId = new Map(allThreads.map((t) => [t.id, t]));
  /** [path, shellThread] pairs: threads that point at a worktree, plus this bot's logged ones. */
  const pairs = [];
  for (const t of allThreads) if (t.worktreePath) pairs.push([t.worktreePath, t]);
  for (const rec of records) {
    const t = byId.get(rec.threadId);
    if (t) pairs.push([rec.worktreePath, t]); // missing from the shell = deleted
  }

  for (const [wtPath, thread] of pairs) {
    const native = normalizePathNative(wtPath);
    threadPaths.add(native);
    if (busyPaths.has(native)) continue;
    const verdict = worktreeHoldVerdict(thread);
    if (verdict.holds) {
      busyPaths.add(native);
      pathReasons.set(native, verdict.reason);
    }
  }

  return { busyPaths, pathReasons, claimedPaths, threadPaths, threadsChecked: true, t3Reachable, warning };
}
