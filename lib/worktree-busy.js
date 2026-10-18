import { readServerRuntime } from "./config.js";
import { getShellSnapshot, orchestrationHeaders } from "./t3-client.js";
import { readThreadLog } from "./thread-log.js";
import { claimedWorktreePaths } from "./worktree-claims.js";
import { findActiveRun } from "./thread-control.js";
import { projectionFromDetail } from "./thread-wait.js";
import { normalizePathNative, pathBusyReason } from "./worktree.js";

const NON_BUSY_SHELL_STATUSES = new Set(["idle", "settled", "archived", "deleted"]);
const ACTIVE_RUN_STATUSES = new Set(["preparing", "starting", "running", "waiting", "queued"]);

/**
 * Whether a thread still blocks reusing its logged worktree path.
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

async function fetchThreadDetailSafe(token, threadId, deps = {}) {
  const fetchImpl = deps.fetch ?? fetch;
  try {
    if (deps.getThreadSnapshot) {
      try {
        const detail = await deps.getThreadSnapshot(token, threadId, deps);
        return { ok: true, detail, missing: false };
      } catch (e) {
        const msg = e?.message ?? String(e);
        if (/\(404\)/.test(msg) || /not found/i.test(msg)) {
          return { ok: true, missing: true };
        }
        return { ok: false, error: msg };
      }
    }
    const { baseUrl } = deps.serverRuntime ?? readServerRuntime();
    const res = await fetchImpl(
      `${baseUrl}/api/orchestration/threads/${encodeURIComponent(threadId)}`,
      { headers: orchestrationHeaders(token) },
    );
    if (res.status === 404) return { ok: true, missing: true };
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      return {
        ok: false,
        error: `GET thread ${threadId} failed (${res.status}): ${body.slice(0, 120)}`,
      };
    }
    return { ok: true, missing: false, detail: await res.json() };
  } catch (e) {
    return { ok: false, error: e?.message ?? String(e) };
  }
}

/**
 * Resolve worktree paths that must not be reused (claims + live threads).
 * @returns {Promise<{ busyPaths: Set<string>, pathReasons: Map<string, string>, t3Reachable: boolean, warning?: string }>}
 */
export async function resolveBusyWorktreePaths(botName, deps = {}) {
  const busyPaths = new Set();
  const pathReasons = new Map();
  let t3Reachable = true;
  let warning;

  const nowMs = deps.nowMs ?? Date.now();
  for (const p of claimedWorktreePaths(botName, nowMs, deps)) {
    const native = normalizePathNative(p);
    busyPaths.add(native);
    pathReasons.set(native, "active 30-minute worktree claim");
  }

  const records = readThreadLog(botName, deps).filter((t) => t.worktreePath && t.threadId);
  if (records.length === 0) {
    return { busyPaths, pathReasons, t3Reachable, warning };
  }

  const token = deps.token;
  if (!token) {
    t3Reachable = false;
    warning =
      "T3 token not available; treating all logged worktree threads as busy (conservative).";
    for (const rec of records) {
      const native = normalizePathNative(rec.worktreePath);
      if (busyPaths.has(native)) continue;
      busyPaths.add(native);
      pathReasons.set(native, "logged thread (no T3 token to verify liveness)");
    }
    return { busyPaths, pathReasons, t3Reachable, warning };
  }

  let shellById = deps.shellThreadsById;
  if (!shellById) {
    try {
      const getShell = deps.getShellSnapshot ?? getShellSnapshot;
      const shell = await getShell(token, deps);
      shellById = new Map((shell.threads ?? []).map((t) => [t.id, t]));
    } catch (e) {
      t3Reachable = false;
      warning = `Could not reach T3 shell API (${e?.message ?? e}); treating logged worktree threads as busy.`;
      for (const rec of records) {
        const native = normalizePathNative(rec.worktreePath);
        if (busyPaths.has(native)) continue;
        busyPaths.add(native);
        pathReasons.set(native, "logged thread (T3 unreachable)");
      }
      return { busyPaths, pathReasons, t3Reachable, warning };
    }
  }

  for (const rec of records) {
    const native = normalizePathNative(rec.worktreePath);
    if (busyPaths.has(native)) continue;

    const shellThread = shellById.get(rec.threadId);
    if (!shellThread) {
      continue;
    }

    const shellStatus = String(shellThread.status ?? "").toLowerCase();
    if (NON_BUSY_SHELL_STATUSES.has(shellStatus)) {
      continue;
    }

    const fetched = await fetchThreadDetailSafe(token, rec.threadId, deps);
    if (!fetched.ok) {
      t3Reachable = false;
      if (!warning) {
        warning = `Could not verify thread ${rec.threadId} (${fetched.error}); treating its worktree as busy.`;
      }
      busyPaths.add(native);
      pathReasons.set(native, `logged thread (T3 error: ${fetched.error})`);
      continue;
    }
    if (fetched.missing) {
      continue;
    }

    const verdict = isThreadBlockingWorktreeReuse({
      shellThread,
      detail: fetched.detail,
    });
    if (verdict.busy) {
      busyPaths.add(native);
      pathReasons.set(native, `logged thread ${rec.threadId}: ${verdict.reason}`);
    }
  }

  return { busyPaths, pathReasons, t3Reachable, warning };
}
