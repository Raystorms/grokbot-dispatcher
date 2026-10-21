import { ORCHESTRATION_V2_WS_METHODS } from "./orchestration-constants.js";
import { newCommandId, newMessageId, orchestrationRpc } from "./ws-rpc.js";

const DISPATCH_TAG = ORCHESTRATION_V2_WS_METHODS.dispatchCommand;
const GET_PROJECTION_TAG = ORCHESTRATION_V2_WS_METHODS.getThreadProjection;

const ACTIVE_RUN_STATUSES = new Set(["preparing", "starting", "running", "waiting"]);

export function findActiveRun(projection) {
  const runs = projection?.runs ?? [];
  for (let i = runs.length - 1; i >= 0; i--) {
    const run = runs[i];
    if (ACTIVE_RUN_STATUSES.has(run.status)) return run;
  }
  return undefined;
}

function turnCapabilitiesForActiveRun(projection, activeRun) {
  const providerThread = projection?.providerThreads?.find(
    (t) => t.id === activeRun.providerThreadId,
  );
  const sessionId = providerThread?.providerSessionId;
  if (!sessionId) return null;
  const session = projection?.providerSessions?.find((s) => s.id === sessionId);
  return session?.capabilities?.turns ?? null;
}

/**
 * Resolve message.dispatch dispatchMode (mirrors client-runtime startThreadTurn without serverResolvedCommandContext).
 */
export function resolveMessageDispatchMode(projection) {
  const activeRun = findActiveRun(projection);
  if (!activeRun) {
    return { dispatchMode: { type: "start_immediately" }, queued: false, mode: "start" };
  }
  const turnCapabilities = turnCapabilitiesForActiveRun(projection, activeRun);
  if (turnCapabilities?.supportsActiveSteering === true) {
    return {
      dispatchMode: { type: "steer_active", targetRunId: activeRun.id },
      queued: false,
      mode: "steer",
    };
  }
  if (turnCapabilities?.supportsQueuedMessages === true) {
    return { dispatchMode: { type: "queue_after_active" }, queued: true, mode: "queue" };
  }
  if (turnCapabilities?.supportsSteeringByInterruptRestart === true) {
    return {
      dispatchMode: { type: "restart_active", targetRunId: activeRun.id },
      queued: false,
      mode: "restart",
    };
  }
  throw new Error(
    `Thread has an active turn (run ${activeRun.id}, status ${activeRun.status}) and this provider cannot accept a follow-up while it runs (no queue, steer, or restart). Interrupt or wait for the turn to finish.`,
  );
}

export function buildMessageDispatchCommand({ threadId, promptText, projection }) {
  const { dispatchMode } = resolveMessageDispatchMode(projection);
  return {
    type: "message.dispatch",
    commandId: newCommandId(),
    createdBy: "user",
    creationSource: "mcp",
    threadId,
    messageId: newMessageId(),
    text: promptText,
    attachments: [],
    dispatchMode,
  };
}

export async function getThreadProjectionOverWs(token, threadId, deps = {}) {
  return orchestrationRpc(
    token,
    GET_PROJECTION_TAG,
    { threadId },
    deps,
  );
}

export async function dispatchOrchestrationCommand(token, command, deps = {}) {
  const result = await orchestrationRpc(token, DISPATCH_TAG, command, deps);
  return result;
}

export function buildRunInterruptCommand({ threadId, runId }) {
  return {
    type: "run.interrupt",
    commandId: newCommandId(),
    threadId,
    runId,
    holdQueue: true,
  };
}

export function buildProviderSessionDetachCommands({ threadId, projection, baseCommandId }) {
  const base = baseCommandId ?? newCommandId();
  const sessions = projection?.providerSessions ?? [];
  return sessions.map((session) => ({
    type: "provider-session.detach",
    commandId: `${base}:detach:${session.id}`,
    threadId,
    providerSessionId: session.id,
    reason: "client-requested",
  }));
}

export async function interruptThreadTurn(token, threadId, deps = {}) {
  const projection = await getThreadProjectionOverWs(token, threadId, deps);
  const activeRun = findActiveRun(projection);
  if (!activeRun) {
    return { interrupted: false, reason: "no-active-run", sequence: 0 };
  }
  const command = buildRunInterruptCommand({ threadId, runId: activeRun.id });
  const result = await dispatchOrchestrationCommand(token, command, deps);
  return { interrupted: true, runId: activeRun.id, ...result };
}

export async function stopThreadProviderSessions(token, threadId, deps = {}) {
  const projection = await getThreadProjectionOverWs(token, threadId, deps);
  const commands = buildProviderSessionDetachCommands({ threadId, projection });
  if (commands.length === 0) {
    return { detachedSessions: 0, sequence: 0 };
  }
  let last = { sequence: 0 };
  for (const command of commands) {
    last = await dispatchOrchestrationCommand(token, command, deps);
  }
  return { detachedSessions: commands.length, ...last };
}

export async function sendThreadFollowUp(token, threadId, promptText, deps = {}) {
  const projection = await getThreadProjectionOverWs(token, threadId, deps);
  const command = buildMessageDispatchCommand({ threadId, promptText, projection });
  const { queued, mode } = resolveMessageDispatchMode(projection);
  // Before dispatch, so the watcher never sees the message without knowing who sent it.
  deps.beforeDispatch?.(command.messageId);
  const result = await dispatchOrchestrationCommand(token, command, deps);
  return {
    messageId: command.messageId,
    commandId: command.commandId,
    queued,
    followUpMode: mode,
    dispatchMode: command.dispatchMode.type,
    ...result,
  };
}
