import { getThreadSnapshot } from "./t3-client.js";

const RUNNING_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);

export function projectionFromDetail(detail) {
  return detail?.projection ?? detail;
}

export function threadShellFromDetail(detail) {
  const projection = projectionFromDetail(detail);
  return projection?.thread ?? detail?.thread ?? null;
}

export function isThreadTurnRunning(thread) {
  if (!thread) return false;
  if (thread.activeRunId) return true;
  if (thread.activityRunStatus && RUNNING_STATUSES.has(thread.activityRunStatus)) return true;
  return RUNNING_STATUSES.has(thread.status);
}

export function trimAssistantText(text, maxLen = 400) {
  if (!text || typeof text !== "string") return null;
  const oneLine = text.replace(/\s+/g, " ").trim();
  if (oneLine.length <= maxLen) return oneLine;
  return `${oneLine.slice(0, maxLen - 1)}…`;
}

export function lastAssistantMessage(projection) {
  const messages = projection?.messages ?? [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role === "assistant") {
      return trimAssistantText(msg.text);
    }
  }
  const summary = projection?.thread?.latestVisibleMessage;
  if (summary?.role === "assistant") {
    return trimAssistantText(summary.text);
  }
  return null;
}

export function summarizeThreadTurn(detail) {
  const projection = projectionFromDetail(detail);
  const thread = threadShellFromDetail(detail);
  const pending = thread?.pendingRuntimeRequest ?? null;
  return {
    state: thread?.status ?? "unknown",
    activeRunId: thread?.activeRunId ?? null,
    running: isThreadTurnRunning(thread),
    lastAssistantMessage: lastAssistantMessage(projection),
    pendingApproval:
      pending && (pending.kind === "approval" || pending.kind === "tool_approval")
        ? { id: pending.id, kind: pending.kind }
        : pending
          ? { id: pending.id, kind: pending.kind }
          : null,
  };
}

export async function waitForThreadSettled(token, threadId, deps = {}) {
  const timeoutSec = deps.timeoutSec ?? 600;
  const pollMs = deps.pollMs ?? 750;
  const deadline = Date.now() + timeoutSec * 1000;
  const getSnapshot = deps.getThreadSnapshot ?? getThreadSnapshot;

  let last;
  while (Date.now() < deadline) {
    last = await getSnapshot(token, threadId, deps);
    const thread = threadShellFromDetail(last);
    if (!isThreadTurnRunning(thread)) {
      return summarizeThreadTurn(last);
    }
    await sleep(pollMs);
  }
  throw new Error(
    `Timed out after ${timeoutSec}s waiting for thread ${threadId} turn to finish (state: ${threadShellFromDetail(last)?.status ?? "unknown"})`,
  );
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
