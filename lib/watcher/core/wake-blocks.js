import { isShellThreadSettled } from "./planning.js";
import { approvalBlock, buildWakeResult, wantsResult } from "../../wake/result.js";
import { threadInstanceId } from "../../wake/usage.js";
import { RESULT_PROJECTION_TTL_MS } from "./constants.js";

/**
 * The blocks a wake carries, read right before its POST: the account's `usage` left (every wake), the
 * `result` block (completed, stalled, job-running or error) and the `approval` block. None of them ever
 * fails a wake: what can't be read is left out or marked `partial`.
 * @param {object} ctx the core's shared context
 */
export function createWakeBlocks(ctx) {
  const { deps, log, liveById, nowMs } = ctx;

  /**
   * Every POST carries the usage left (`usage`, lib/wake/usage.js), read when it is sent so a re-send
   * has fresh numbers. Read before a send's last checks (settled, handed back, paused, read), so a
   * state that went stale while it was read is not sent. The reader is bounded and never fails;
   * anything else wrong sends the wake without it.
   */
  const usageFor = (threadId) =>
    typeof deps.usageForWake !== "function"
      ? Promise.resolve(null)
      : Promise.resolve()
          .then(() => deps.usageForWake(threadInstanceId(liveById.get(threadId))))
          .then((usage) => (usage && typeof usage === "object" ? usage : null))
          .catch(() => null);

  /** threadId -> { sig, atMs, promise }: the projection read for a wake's result or approval block */
  const resultProjections = new Map();
  /** The thread's projection for a wake's result or approval block, read at most once per RESULT_PROJECTION_TTL_MS while the thread is unchanged. */
  function resultProjection(fetch, threadId) {
    const live = liveById.get(threadId) ?? {};
    // A new run, a new state or a new request is a different thing to read: only the same state is shared
    // (a completed wake and the stalled one that follows it).
    const sig = [live.latestRunId, live.status, live.activeRunId, live.pendingRuntimeRequest?.id, live.latestRunCompletedAt, live.updatedAt].join("|");
    const hit = resultProjections.get(threadId);
    if (hit && hit.sig === sig && nowMs() - hit.atMs < RESULT_PROJECTION_TTL_MS) return hit.promise;
    const entry = { sig, atMs: nowMs(), promise: null };
    const forget = () => {
      if (resultProjections.get(threadId) === entry) resultProjections.delete(threadId);
    };
    entry.promise = Promise.resolve()
      .then(() => fetch(threadId))
      .then(
        (projection) => {
          if (!projection) forget();
          return projection;
        },
        (e) => {
          forget();
          throw e;
        },
      );
    resultProjections.set(threadId, entry);
    return entry.promise;
  }

  /**
   * The payload with its `result` block, for a completed, stalled or error wake. Never fails: if the
   * projection can't be read the block has only what the shell knows (`partial: true`).
   */
  function withResult(item) {
    const status = item.payload.status;
    if (!wantsResult(status) || item.payload.result) return Promise.resolve(item.payload);
    const sep = item.key.indexOf(":");
    const runId = item.runId ?? (sep >= 0 ? item.key.slice(sep + 1) : null);
    const live = liveById.get(item.threadId) ?? {};
    const fetch = deps.fetchResultProjection ?? deps.fetchProjection;
    const attempt = (fn) =>
      Promise.resolve()
        .then(fn)
        .catch((e) => {
          log("result-lookup-failed", { bot: item.bot, threadId: item.threadId, error: e?.message ?? String(e) });
          return null;
        });
    return Promise.all([
      typeof fetch === "function" ? attempt(() => resultProjection(fetch, item.threadId)) : null,
      typeof deps.headCommit === "function" ? attempt(() => deps.headCommit({ worktreePath: live.worktreePath, branch: live.branch })) : null,
    ])
      .then(([projection, commit]) => ({ ...item.payload, result: buildWakeResult({ status, shellThread: live, projection, runId, commit }) }))
      .catch((e) => {
        log("result-failed", { bot: item.bot, threadId: item.threadId, error: e?.message ?? String(e) });
        return item.payload;
      });
  }

  /**
   * An approval wake with what is being approved and a coarse risk hint (lib/wake/risk-hint.js), from the
   * projection (same bounded lookup as a result block). Never fails: without the projection the block
   * has the request kind and a hint from it alone (`partial: true`).
   */
  function withApproval(item) {
    if (item.payload.approval) return item.payload;
    const requestId = item.key.slice(item.key.indexOf(":") + 1);
    const live = liveById.get(item.threadId) ?? {};
    const kind = live.pendingRuntimeRequest?.id === requestId ? live.pendingRuntimeRequest.kind : null;
    const fetch = deps.fetchResultProjection ?? deps.fetchProjection;
    // No projection to read: the block from the kind alone, without waiting.
    if (typeof fetch !== "function") return { ...item.payload, approval: approvalBlock({ projection: null, requestId, kind }) };
    return Promise.resolve()
      .then(() => resultProjection(fetch, item.threadId))
      .catch((e) => {
        log("approval-lookup-failed", { bot: item.bot, threadId: item.threadId, error: e?.message ?? String(e) });
        return null;
      })
      .then((projection) => ({ ...item.payload, approval: approvalBlock({ projection, requestId, kind }) }))
      .catch((e) => {
        log("approval-failed", { bot: item.bot, threadId: item.threadId, error: e?.message ?? String(e) });
        return item.payload;
      });
  }

  /** Drop cached projections of threads that are gone or settled, and expired ones (see pruneThreadCaches). */
  function prune(gone) {
    for (const [id, entry] of [...resultProjections]) {
      if (gone(id) || isShellThreadSettled(liveById.get(id)) || nowMs() - entry.atMs >= RESULT_PROJECTION_TTL_MS) resultProjections.delete(id);
    }
  }

  return { usageFor, withResult, withApproval, prune };
}
