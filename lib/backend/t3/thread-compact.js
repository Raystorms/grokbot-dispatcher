import { newCommandId, newMessageId } from "./ws-rpc.js";
import {
  dispatchOrchestrationCommand,
  getThreadProjectionOverWs,
} from "./thread-control.js";
import { getThreadSnapshot } from "./client.js";
import { projectionFromDetail } from "./thread-wait.js";
import { parseTimeoutSec } from "../../timeouts.js";

/** Same maintenance text as the T3 web app “Compact context” button (trimmed /compact, no attachments). */
export const COMPACT_MAINTENANCE_TEXT = "/compact";

/** Orchestration path only — server routes bare `/compact` to `compactThread` (RunExecutionService). */
export const COMPACT_METHOD = "message.dispatch";

const PROVIDER_COMPACTION_UNSUPPORTED = "This provider does not support context compaction.";

/** Runs that must finish before compaction (do not queue). */
export const BLOCKING_RUN_STATUSES = new Set([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);

export function findBlockingRun(projection) {
  const runs = projection?.runs ?? [];
  for (let i = runs.length - 1; i >= 0; i--) {
    const run = runs[i];
    if (BLOCKING_RUN_STATUSES.has(run.status)) return run;
  }
  return undefined;
}

export function findPendingRuntimeRequest(projection) {
  return (projection?.runtimeRequests ?? []).find((r) => r.status === "pending");
}

export function assertThreadReadyForCompaction(projection) {
  const blocking = findBlockingRun(projection);
  if (blocking) {
    throw new Error(
      `Cannot compact while a turn is ${blocking.status} (run ${blocking.id}). Interrupt or wait for it to finish; compaction is not queued.`,
    );
  }
  const pending = findPendingRuntimeRequest(projection);
  if (pending) {
    throw new Error(
      `Cannot compact while waiting on approval (${pending.kind}, request ${pending.id}). Resolve or reject the approval first.`,
    );
  }
}

export function resolveThreadProvider(projection) {
  const thread = projection?.thread;
  const providerThreads = projection?.providerThreads ?? [];
  if (providerThreads.length === 0) return null;

  let providerThread = null;
  if (thread?.activeProviderThreadId) {
    providerThread = providerThreads.find((t) => t.id === thread.activeProviderThreadId);
  }
  if (!providerThread) {
    const sorted = [...providerThreads].sort((a, b) => {
      const ao = a.lastRunOrdinal ?? a.firstRunOrdinal ?? 0;
      const bo = b.lastRunOrdinal ?? b.firstRunOrdinal ?? 0;
      return bo - ao;
    });
    providerThread = sorted[0];
  }
  if (!providerThread) return null;
  return {
    instanceId: providerThread.providerInstanceId,
    driver: providerThread.driver,
  };
}

export function buildCompactDispatchCommand({ threadId }) {
  return {
    type: "message.dispatch",
    commandId: newCommandId(),
    createdBy: "user",
    creationSource: "mcp",
    threadId,
    messageId: newMessageId(),
    text: COMPACT_MAINTENANCE_TEXT,
    attachments: [],
    dispatchMode: { type: "start_immediately" },
  };
}

export function compactionItemIds(projection) {
  return new Set(
    (projection?.turnItems ?? [])
      .filter((item) => item?.type === "compaction")
      .map((item) => item.id),
  );
}

export function newestCompactionItem(projection, excludeIds = new Set()) {
  const items = (projection?.turnItems ?? []).filter(
    (item) => item?.type === "compaction" && !excludeIds.has(item.id),
  );
  if (items.length === 0) return null;
  return items[items.length - 1];
}

export function tokenCountFields(item) {
  const fields = {};
  if (item?.beforeTokenCount !== undefined) fields.beforeTokenCount = item.beforeTokenCount;
  if (item?.afterTokenCount !== undefined) fields.afterTokenCount = item.afterTokenCount;
  return fields;
}

export function compactionOutcomeFromItem(item) {
  if (!item) return { compacted: "unknown", detail: "No compaction turn item observed yet." };
  const tokens = tokenCountFields(item);
  if (item.status === "completed") {
    const tokenLabel =
      tokens.beforeTokenCount !== undefined && tokens.afterTokenCount !== undefined
        ? `${tokens.beforeTokenCount}→${tokens.afterTokenCount} tokens`
        : null;
    return {
      compacted: true,
      detail: tokenLabel ? `Compaction completed (${tokenLabel}).` : "Compaction completed.",
      compactionItemId: item.id,
      status: item.status,
      ...tokens,
    };
  }
  if (item.status === "failed") {
    return {
      compacted: false,
      detail: "Compaction turn item failed.",
      compactionItemId: item.id,
      status: item.status,
      ...tokens,
    };
  }
  return {
    compacted: "unknown",
    detail: `Compaction turn item status: ${item.status}.`,
    compactionItemId: item.id,
    status: item.status,
    ...tokens,
  };
}

export async function waitForCompactionItem(token, threadId, deps = {}) {
  const timeoutSec = deps.timeoutSec ?? parseTimeoutSec(deps.timeoutRaw);
  const pollMs = deps.pollMs ?? 750;
  const excludeIds = deps.baselineCompactionIds ?? new Set();
  const getSnapshot = deps.getThreadSnapshot ?? getThreadSnapshot;
  const deadline = Date.now() + timeoutSec * 1000;
  let lastItem = null;

  while (Date.now() < deadline) {
    const detail = await getSnapshot(token, threadId, deps);
    const projection = projectionFromDetail(detail);
    const item = newestCompactionItem(projection, excludeIds);
    if (item) {
      lastItem = item;
      if (item.status === "completed" || item.status === "failed") {
        return compactionOutcomeFromItem(item);
      }
    }
    await sleep(pollMs);
  }
  if (lastItem) {
    return {
      ...compactionOutcomeFromItem(lastItem),
      detail: `Timed out after ${timeoutSec}s with compaction still ${lastItem.status}.`,
    };
  }
  throw new Error(
    `Timed out after ${timeoutSec}s waiting for a compaction turn item on thread ${threadId}.`,
  );
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function isProviderCompactionUnsupportedError(error) {
  const message = error?.message ?? String(error);
  return message.includes(PROVIDER_COMPACTION_UNSUPPORTED);
}

export async function compactThreadContext(token, threadId, deps = {}) {
  const getProjection = deps.getThreadProjectionOverWs ?? getThreadProjectionOverWs;
  const dispatchCommand = deps.dispatchOrchestrationCommand ?? dispatchOrchestrationCommand;

  const projection = await getProjection(token, threadId, deps);
  assertThreadReadyForCompaction(projection);

  const provider = resolveThreadProvider(projection)?.driver ?? null;
  const baselineCompactionIds = compactionItemIds(projection);
  const command = buildCompactDispatchCommand({ threadId });

  // Recorded before dispatch: the watcher must never see the message without knowing who sent
  // it, and the record must not depend on the wait below succeeding.
  deps.beforeDispatch?.(command.messageId);
  let dispatchResult;
  try {
    dispatchResult = await dispatchCommand(token, command, deps);
  } catch (error) {
    if (isProviderCompactionUnsupportedError(error)) {
      return {
        ok: false,
        threadId,
        provider,
        method: COMPACT_METHOD,
        compacted: false,
        detail: PROVIDER_COMPACTION_UNSUPPORTED,
      };
    }
    throw error;
  }

  const out = {
    ok: true,
    threadId,
    provider,
    method: COMPACT_METHOD,
    messageId: command.messageId,
    commandId: command.commandId,
    compacted: "unknown",
    detail: "Compaction requested.",
    ...dispatchResult,
  };

  if (deps.wait) {
    const waitOutcome = await waitForCompactionItem(token, threadId, {
      ...deps,
      baselineCompactionIds,
      timeoutSec: deps.timeoutSec ?? parseTimeoutSec(deps.timeoutRaw),
    });
    out.compacted = waitOutcome.compacted;
    out.detail = waitOutcome.detail;
    if (waitOutcome.compactionItemId) out.compactionItemId = waitOutcome.compactionItemId;
    if (waitOutcome.status) out.compactionStatus = waitOutcome.status;
    if (waitOutcome.beforeTokenCount !== undefined) {
      out.beforeTokenCount = waitOutcome.beforeTokenCount;
    }
    if (waitOutcome.afterTokenCount !== undefined) {
      out.afterTokenCount = waitOutcome.afterTokenCount;
    }
  }

  return out;
}
