import { getShellSnapshot, getThreadSnapshot } from "./client.js";
import { readThreadLog } from "../../state/thread-log.js";
import { claimedWorktreePaths } from "../../state/worktree-claims.js";
import { findActiveRun } from "./thread-control.js";
import { projectionFromDetail } from "./thread-wait.js";
import { normalizePathNative } from "../../worktree/paths.js";
import { recordBackend } from "../default.js";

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
 * `heldPaths` are the ones a thread holds, apart from this bot's own claims (a claimed worktree is
 * still this bot's to resume); when T3 can't be asked, every path this bot logged a thread on.
 * A thread's reason wins over the claim's in `pathReasons`. `threadsChecked` is true only when T3's
 * thread list was read, so `heldPaths` is complete.
 * @returns {Promise<{ busyPaths: Set<string>, heldPaths: Set<string>, threadsChecked: boolean, pathReasons: Map<string, string>, t3Reachable: boolean, warning?: string }>}
 */
export async function resolveBusyWorktreePaths(botName, deps = {}) {
  const busyPaths = new Set();
  const heldPaths = new Set();
  const pathReasons = new Map();
  let t3Reachable = true;
  let warning;

  const nowMs = deps.nowMs ?? Date.now();
  for (const p of claimedWorktreePaths(botName, nowMs, deps)) {
    const native = normalizePathNative(p);
    busyPaths.add(native);
    pathReasons.set(native, "active 30-minute worktree claim");
  }
  const hold = (native, reason) => {
    busyPaths.add(native);
    if (!heldPaths.has(native)) pathReasons.set(native, reason);
    heldPaths.add(native);
  };

  const logged = readThreadLog(botName, deps).filter((t) => t.worktreePath && t.threadId);
  // A thread this bot runs on another backend (a Claude Code session) is not in T3's shell, so T3 can't tell whether
  // it is settled: it holds its worktree.
  for (const rec of logged) {
    if (recordBackend(rec) !== "t3") hold(normalizePathNative(rec.worktreePath), `logged ${recordBackend(rec)} thread ${rec.threadId} (its backend isn't asked here)`);
  }
  const records = logged.filter((rec) => recordBackend(rec) === "t3");
  const markLoggedBusy = (reason) => {
    for (const rec of records) hold(normalizePathNative(rec.worktreePath), reason);
  };

  const token = deps.token;
  if (!token) {
    if (records.length > 0) {
      t3Reachable = false;
      warning = "T3 token not available; treating all logged worktree threads as busy (conservative).";
      markLoggedBusy("logged thread (no T3 token to verify it is settled)");
    }
    return { busyPaths, heldPaths, threadsChecked: false, pathReasons, t3Reachable, warning };
  }

  let shell = deps.shell;
  if (!shell) {
    try {
      const getShell = deps.getShellSnapshot ?? getShellSnapshot;
      shell = await getShell(token, deps);
    } catch (e) {
      if (e?.code === "t3-auth") throw e;
      t3Reachable = false;
      warning = `Could not reach T3 shell API (${e?.message ?? e}); treating logged worktree threads as busy.`;
      markLoggedBusy("logged thread (T3 unreachable)");
      return { busyPaths, heldPaths, threadsChecked: false, pathReasons, t3Reachable, warning };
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
    const verdict = worktreeHoldVerdict(thread);
    if (verdict.holds) hold(normalizePathNative(wtPath), verdict.reason);
  }

  return { busyPaths, heldPaths, threadsChecked: true, pathReasons, t3Reachable, warning };
}

/**
 * Refuse branch switch when any thread on this project still has an active turn (shared root checkout).
 */
export async function assertNoActiveTurnOnProject(token, projectId, deps = {}) {
  const getShell = deps.getShellSnapshot ?? getShellSnapshot;
  const shell = deps.shell ?? await getShell(token, deps);
  const threads = (shell.threads ?? []).filter((t) => t.projectId === projectId);
  const getDetail = deps.getThreadSnapshot ?? getThreadSnapshot;

  for (const shellThread of threads) {
    const shellStatus = String(shellThread.status ?? "").toLowerCase();
    if (NON_BUSY_SHELL_STATUSES.has(shellStatus)) continue;

    let detail = deps.detailById?.[shellThread.id];
    if (detail === undefined) {
      detail = await getDetail(token, shellThread.id, deps);
    }
    const verdict = isThreadBlockingWorktreeReuse({ shellThread, detail });
    if (verdict.busy) {
      throw new Error(
        `Project has thread ${shellThread.id} with an active turn (${verdict.reason}); cannot switch branches for launch.`,
      );
    }
  }
}
