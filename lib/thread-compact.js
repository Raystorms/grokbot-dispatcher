import { readFileSync, existsSync } from "node:fs";
import { newCommandId, newMessageId } from "./ws-rpc.js";
import {
  dispatchOrchestrationCommand,
  getThreadProjectionOverWs,
} from "./thread-control.js";
import { getThreadSnapshot } from "./t3-client.js";
import { providerCachePath } from "./paths.js";
import { projectionFromDetail, parseTimeoutSec } from "./thread-wait.js";

export const COMPACT_MAINTENANCE_TEXT = "/compact";

/** Runs that must finish before compaction (do not queue). */
export const BLOCKING_RUN_STATUSES = new Set([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);

/**
 * Drivers whose T3 orchestration adapters expose `compactThread` for `/compact`
 * (pingdotgg/t3code @ d5b7095 — RunExecutionService.ts, Adapters/*).
 */
export const SERVER_NATIVE_COMPACT_DRIVERS = new Set([
  "claudeAgent",
  "codex",
  "cursor",
  "opencode",
  "acp",
  "muse",
  "pi",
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

export function readProviderStatusCache(instanceId, deps = {}) {
  const filePath = deps.providerCachePath?.(instanceId) ?? providerCachePath(instanceId);
  const readFile = deps.readFileSync ?? readFileSync;
  const exists = deps.existsSync ?? existsSync;
  if (!exists(filePath)) return null;
  try {
    return JSON.parse(readFile(filePath, "utf8"));
  } catch {
    return null;
  }
}

export function cacheAdvertisesCompactCommand(cache) {
  if (!cache || cache.slashCommandsPending) return false;
  return (cache.slashCommands ?? []).some(
    (cmd) => typeof cmd?.name === "string" && cmd.name.trim().toLowerCase() === "compact",
  );
}

export function nativeCompactionMethod(driver) {
  if (driver === "codex") {
    return "message.dispatch:/compact (CodexAdapterV2 → thread/compact/start)";
  }
  if (driver === "claudeAgent") {
    return "message.dispatch:/compact (ClaudeAdapterV2 → agent SDK /compact prompt)";
  }
  return "message.dispatch:/compact";
}

export function resolveCompactionSupport(provider, deps = {}) {
  if (!provider?.driver || !provider?.instanceId) {
    return {
      supported: false,
      reason: "Thread has no provider thread to compact.",
      provider: null,
      method: null,
    };
  }
  const cache = readProviderStatusCache(provider.instanceId, deps);
  const slashCommandAdvertised = cacheAdvertisesCompactCommand(cache);
  if (!SERVER_NATIVE_COMPACT_DRIVERS.has(provider.driver)) {
    const cacheHint = slashCommandAdvertised
      ? " (cache lists /compact, but this driver has no T3 compactThread adapter)"
      : "";
    return {
      supported: false,
      reason: `Provider "${provider.driver}" (${provider.instanceId}) has no known T3 compaction adapter${cacheHint}.`,
      provider: provider.driver,
      method: null,
      instanceId: provider.instanceId,
    };
  }
  return {
    supported: true,
    provider: provider.driver,
    instanceId: provider.instanceId,
    method: nativeCompactionMethod(provider.driver),
    slashCommandAdvertised,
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

export function compactionOutcomeFromItem(item) {
  if (!item) return { compacted: "unknown", detail: "No compaction turn item observed yet." };
  if (item.status === "completed") {
    const tokens =
      item.beforeTokenCount !== undefined && item.afterTokenCount !== undefined
        ? `${item.beforeTokenCount}→${item.afterTokenCount} tokens`
        : null;
    return {
      compacted: true,
      detail: tokens ? `Compaction completed (${tokens}).` : "Compaction completed.",
      compactionItemId: item.id,
      status: item.status,
    };
  }
  if (item.status === "failed") {
    return {
      compacted: false,
      detail: "Compaction turn item failed.",
      compactionItemId: item.id,
      status: item.status,
    };
  }
  return {
    compacted: "unknown",
    detail: `Compaction turn item status: ${item.status}.`,
    compactionItemId: item.id,
    status: item.status,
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
    const blocking = findBlockingRun(projection);
    if (!blocking && lastItem) {
      return compactionOutcomeFromItem(lastItem);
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

export async function compactThreadContext(token, threadId, deps = {}) {
  const projection = await getThreadProjectionOverWs(token, threadId, deps);
  assertThreadReadyForCompaction(projection);

  const providerInfo = resolveThreadProvider(projection);
  const support = resolveCompactionSupport(providerInfo, deps);
  if (!support.supported) {
    return {
      ok: false,
      threadId,
      provider: support.provider,
      method: support.method,
      compacted: false,
      detail: support.reason,
    };
  }

  const baselineCompactionIds = compactionItemIds(projection);
  const command = buildCompactDispatchCommand({ threadId });
  const dispatchResult = await dispatchOrchestrationCommand(token, command, deps);

  const out = {
    ok: true,
    threadId,
    provider: support.provider,
    method: support.method,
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
  }

  return out;
}
