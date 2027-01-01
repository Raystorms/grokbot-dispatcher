import { getThreadSnapshot } from "./client.js";
import { findActiveRun } from "./thread-control.js";
import { sleep } from "../../timeouts.js";
import { oneLine } from "../../text.js";

export function projectionFromDetail(detail) {
  return detail?.projection ?? detail;
}

export function isProjectionTurnRunning(projection) {
  return findActiveRun(projection) !== undefined;
}

export function deriveThreadState(projection) {
  const active = findActiveRun(projection);
  return active?.status ?? "idle";
}

/** One line, cut to `maxLen`; null for a non-string or empty `text` (whitespace-only text gives ""). */
export function trimAssistantText(text, maxLen = 400) {
  return typeof text === "string" && text ? oneLine(text, maxLen) : null;
}

export function lastAssistantMessage(projection) {
  const messages = projection?.messages ?? [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role === "assistant") {
      return trimAssistantText(msg.text);
    }
  }
  return null;
}

function pendingRuntimeRequestSummary(projection) {
  const pending = (projection?.runtimeRequests ?? []).filter((r) => r.status === "pending");
  const first = pending[0];
  if (!first) return null;
  return { id: first.id, kind: first.kind, type: first.kind === "user_input" ? "question" : "approval" };
}

export function summarizeThreadTurn(detail) {
  const projection = projectionFromDetail(detail);
  const active = findActiveRun(projection);
  const latestRun = [...(projection?.runs ?? [])].sort((a, b) => (b.ordinal ?? 0) - (a.ordinal ?? 0))[0];
  return {
    state: deriveThreadState(projection),
    // "idle" also covers a run that failed; this says how the last run ended.
    lastRunStatus: latestRun?.status ?? null,
    lastRunId: latestRun?.id ?? null,
    activeRunId: active?.id ?? null,
    running: isProjectionTurnRunning(projection),
    lastAssistantMessage: lastAssistantMessage(projection),
    pendingApproval: pendingRuntimeRequestSummary(projection),
  };
}

export async function waitForThreadSettled(token, threadId, deps = {}) {
  const timeoutSec = deps.timeoutSec ?? 600;
  const pollMs = deps.pollMs ?? 750;
  const deadline = Date.now() + timeoutSec * 1000;
  const getSnapshot = deps.getThreadSnapshot ?? getThreadSnapshot;
  const options = { ...deps, closeConnection: (deps.platform ?? process.platform) === "win32" };

  let last;
  while (Date.now() < deadline) {
    last = await getSnapshot(token, threadId, options);
    const projection = projectionFromDetail(last);
    // A turn waiting on a question or approval stays "running"; return so the caller can answer it.
    if (!isProjectionTurnRunning(projection) || pendingRuntimeRequestSummary(projection)) {
      return summarizeThreadTurn(last);
    }
    await sleep(pollMs);
  }
  const state = deriveThreadState(projectionFromDetail(last));
  throw new Error(
    `Timed out after ${timeoutSec}s waiting for thread ${threadId} turn to finish (state: ${state})`,
  );
}

