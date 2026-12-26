import { ORCHESTRATION_V2_WS_METHODS } from "./orchestration-constants.js";
import { attachmentRefs, discardAttachments, uploadAttachments } from "./attachments.js";
import { summarizeAttachments } from "../../attachment-files.js";
import { newCommandId, newMessageId, orchestrationRpc } from "./ws-rpc.js";
import { redactedError } from "../../redact.js";
import { firstToggle, modelToggles } from "../../model-toggles.js";
import { toggleError } from "../errors.js";
import { selectionForFollowUp } from "./manifest.js";

const DISPATCH_TAG = ORCHESTRATION_V2_WS_METHODS.dispatchCommand;
const GET_PROJECTION_TAG = ORCHESTRATION_V2_WS_METHODS.getThreadProjection;

const ACTIVE_RUN_STATUSES = new Set(["preparing", "starting", "running", "waiting"]);

/** The newest run whose status is in `statuses` (a Set), or undefined. */
export function lastRunIn(projection, statuses) {
  const runs = projection?.runs ?? [];
  for (let i = runs.length - 1; i >= 0; i--) {
    const run = runs[i];
    if (statuses.has(run.status)) return run;
  }
  return undefined;
}

export const findActiveRun = (projection) => lastRunIn(projection, ACTIVE_RUN_STATUSES);

export function turnCapabilitiesForActiveRun(projection, activeRun) {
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
export function resolveMessageDispatchMode(projection, changingModel = false) {
  const activeRun = findActiveRun(projection);
  if (!activeRun) {
    return { dispatchMode: { type: "start_immediately" }, queued: false, mode: "start" };
  }
  const turnCapabilities = turnCapabilitiesForActiveRun(projection, activeRun);
  // A steer adds text to a turn already running with its original model options.
  if (!changingModel && turnCapabilities?.supportsActiveSteering === true) {
    return {
      dispatchMode: { type: "steer_active", targetRunId: activeRun.id },
      queued: false,
      mode: "steer",
    };
  }
  if (turnCapabilities?.supportsQueuedMessages === true) {
    return { dispatchMode: { type: "queue_after_active" }, queued: true, mode: "queue" };
  }
  if (changingModel) {
    throw toggleError("model", "The active turn cannot queue a new turn with different model options", "Wait for the running turn to finish, then retry.");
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

/** `attachments`: uploaded files (pending ids from uploadAttachments); T3 claims them with the message. */
export function buildMessageDispatchCommand({ threadId, promptText, projection, attachments = [], modelSelection }) {
  const { dispatchMode } = resolveMessageDispatchMode(projection, Boolean(modelSelection));
  return {
    type: "message.dispatch",
    commandId: newCommandId(),
    createdBy: "user",
    creationSource: "mcp",
    threadId,
    messageId: newMessageId(),
    text: promptText,
    attachments: attachmentRefs(attachments),
    dispatchMode,
    ...(modelSelection ? { modelSelection } : {}),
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

/**
 * `stop`: the active run, if any, is interrupted first (detaching alone leaves it running on the provider side, to
 * fail later on its own), then every provider session is detached. `interrupted` says whether a run was ended. A
 * follow-up queued behind the run is held, as `interrupt` holds it (`holdQueue`), so nothing starts after the stop.
 *
 * When the interrupt fails, the thread is read again. With no run going any more (it ended meanwhile, or the interrupt
 * ended it although its answer was lost), that is said (`runEnded: true`) and the sessions are detached. With a run still
 * going (that one, or a follow-up that started meanwhile), or when the thread can't be read, nothing is detached:
 * detaching would leave that run to fail later by itself, so `stop` changes nothing and says so (`runActive`, the
 * going run's `runId`, `interruptError`, `detachedSessions: 0`, a `note` pointing at `interrupt`). A detach that fails
 * after the run was ended rethrows with `stopInterrupted: true` on the error, so the caller knows it was ended all the same.
 */
export async function stopThreadProviderSessions(token, threadId, deps = {}) {
  const projection = await getThreadProjectionOverWs(token, threadId, deps);
  const activeRun = findActiveRun(projection);
  let run = { interrupted: false };
  let last = { sequence: 0 };
  if (activeRun) {
    try {
      last = await dispatchOrchestrationCommand(token, buildRunInterruptCommand({ threadId, runId: activeRun.id }), deps);
      run = { interrupted: true, runId: activeRun.id };
    } catch (e) {
      run = await afterFailedInterrupt(token, threadId, activeRun.id, e, deps);
      if (run.runActive) return { ...run, detachedSessions: 0, sequence: 0 };
    }
  }
  const commands = buildProviderSessionDetachCommands({ threadId, projection });
  try {
    for (const command of commands) {
      last = await dispatchOrchestrationCommand(token, command, deps);
    }
  } catch (e) {
    if ((run.interrupted || run.runEnded) && e && typeof e === "object") e.stopInterrupted = true;
    throw e;
  }
  return { ...run, detachedSessions: commands.length, sequence: last?.sequence ?? 0, ...(last && typeof last === "object" ? last : {}) };
}

/**
 * What a refused (or unanswered) interrupt of `runId` left: no run going any more (`runEnded`), or a run still going,
 * that one or another (a queued follow-up that started meanwhile), or a thread that can't be read (`runActive`).
 */
async function afterFailedInterrupt(token, threadId, runId, error, deps) {
  let going = { id: runId };
  try {
    going = findActiveRun(await getThreadProjectionOverWs(token, threadId, deps)) ?? null;
  } catch {
    // Can't be read: say it may still be going, the safe report.
  }
  if (!going) return { interrupted: false, runId, runEnded: true };
  return {
    interrupted: false,
    runId: going.id ?? runId,
    runActive: true,
    interruptError: redactedError(error),
    note: `The run could not be interrupted and may still be going, so nothing was detached; end it with: grokbot-dispatcher interrupt --bot <id> --thread ${threadId}`,
  };
}

/** T3 Nightly orders each queue by position, then merges queue heads by request time.
 * Delegated completions always follow the current conversation, so they never set the next model.
 */
function queueTailSelection({ runs = [], messages = [], thread }) {
  const queued = runs.filter((r) => r.status === "queued");
  if (!queued.length) return thread?.modelSelection;
  queued.sort((a, b) => (a.queuePosition ?? a.ordinal) - (b.queuePosition ?? b.ordinal) || a.ordinal - b.ordinal);
  const byId = new Map(messages.map((message) => [message.id, message]));
  const notifications = [];
  const prompts = [];
  for (const run of queued) {
    const message = byId.get(run.userMessageId);
    if (message?.delegatedCompletion !== undefined) continue;
    (message?.notification ? notifications : prompts).push(run);
  }
  let tail;
  let i = 0;
  let j = 0;
  while (i < notifications.length || j < prompts.length) {
    const notify = j === prompts.length || (i < notifications.length && Date.parse(notifications[i].requestedAt) <= Date.parse(prompts[j].requestedAt));
    const run = notify ? notifications[i++] : prompts[j++];
    const message = byId.get(run.userMessageId);
    const buffered = message?.createdBy === "agent" && message.creationSource === "provider";
    if (message?.followsThreadSelection || (message?.notification?.source?.kind === "monitor" && !buffered)) continue;
    tail = run.modelSelection;
  }
  return tail ?? thread?.modelSelection;
}

/** What separates the queued message from a follow-up folded into it (`send --fold`). */
export const FOLD_SEPARATOR = "\n\n";

/**
 * The queued run a follow-up can be folded into (`send --fold`): the latest run still `queued` (not started), when its
 * queue isn't held and its user message is one this bot sent (`ownMessage(messageId)`, the bot's sent log) and is a plain
 * message T3 lets anyone edit (not a delegated task's result or a notification T3 delivers by itself, not a guest's).
 * Else null: never an earlier queued run, which would put the follow-up ahead of what was queued after it.
 * @returns {{ run: object, message: object } | null}
 */
export function foldTarget(projection, ownMessage) {
  const runs = projection?.runs ?? [];
  for (let i = runs.length - 1; i >= 0; i--) {
    const run = runs[i];
    if (run?.status !== "queued" || run.startedAt) continue;
    if (run.queueHeld === true || !run.userMessageId) return null;
    const message = (projection?.messages ?? []).find((m) => m?.id === run.userMessageId);
    // A text the projection shows cut would lose its end: the edit replaces the whole message.
    if (!message || typeof message.text !== "string" || !message.text.trim() || message.truncated === true) return null;
    if (message.delegatedCompletion !== undefined || message.notification !== undefined || message.context?.guest !== undefined) return null;
    return typeof ownMessage === "function" && ownMessage(message.id) ? { run, message } : null;
  }
  return null;
}

/** T3's `queued-run.edit`: the queued run's message replaced by `text` (its attachments kept). */
function buildQueuedRunEditCommand({ threadId, runId, text }) {
  return { type: "queued-run.edit", commandId: newCommandId(), threadId, runId, text };
}

/**
 * `send --fold`: the follow-up appended to the bot's own message still queued in the thread (foldTarget), so it runs
 * in that run instead of a run of its own (which ends in a wake of its own). `{ folded }` when it went in; `{}` when
 * there is nothing to fold into; `{ refused }` (T3's reason) when T3 refused the edit (the run started meanwhile, or a
 * T3 without the command): the caller then sends as usual. A lost reply (`outcomeUnknown`) throws: the edit may have
 * landed, so sending it again could repeat it.
 */
async function foldIntoQueued(token, threadId, promptText, projection, deps) {
  const target = foldTarget(projection, deps.ownMessage);
  if (!target) return {};
  if (deps.dryRun) {
    const modelSelection = target.message.followsThreadSelection ? projection.thread?.modelSelection : target.run.modelSelection ?? projection.thread?.modelSelection;
    return { folded: { dryRun: true, dispatchMode: "queued-run.edit", foldedInto: target.run.id, modelSelection } };
  }
  const command = buildQueuedRunEditCommand({ threadId, runId: target.run.id, text: `${target.message.text.replace(/\s+$/, "")}${FOLD_SEPARATOR}${promptText}` });
  // The message keeps its id: recorded (again) as the bot's before the edit goes out. `fold: true`: that id was there
  // before this send, so where it landed says nothing about whether the edit did (a `--key` retry mustn't replay it).
  deps.beforeDispatch?.(target.message.id, { fold: true });
  try {
    const result = await dispatchOrchestrationCommand(token, command, deps);
    return { folded: { messageId: target.message.id, commandId: command.commandId, queued: true, followUpMode: "fold", dispatchMode: "queued-run.edit", foldedInto: target.run.id, ...result } };
  } catch (e) {
    if (e?.outcomeUnknown) throw e;
    return { refused: String(e?.message ?? e) };
  }
}

/** Only an actual queue dispatch inherits a queued selection. A new turn can start ahead of a held queue. */
function followUpPlan(projection, deps) {
  const changing = Boolean(firstToggle(deps));
  const dispatch = resolveMessageDispatchMode(projection, changing);
  const current = dispatch.queued && (changing || deps.dryRun) ? queueTailSelection(projection) : projection.thread?.modelSelection;
  const modelSelection = changing ? selectionForFollowUp(current, deps, deps.caches) : undefined;
  return { ...dispatch, current, modelSelection };
}

/**
 * `deps.attachments`: files checked by inspectAttachmentPaths. They are uploaded to T3 only once the
 * thread is known to accept the message, and before anything is dispatched: if T3 refuses a file,
 * this throws and no turn starts. `deps.fold` (with `deps.ownMessage`): a text-only follow-up is appended to the bot's
 * own message still queued in the thread when there is one (foldIntoQueued), else sent as usual (steered into the
 * running turn when the provider can, queued after it, or a new turn on an idle thread).
 */
export async function sendThreadFollowUp(token, threadId, promptText, deps = {}) {
  let projection = await getThreadProjectionOverWs(token, threadId, deps);
  let foldRefused = null;
  if (deps.fold && !deps.attachments?.length) {
    const { folded, refused } = await foldIntoQueued(token, threadId, promptText, projection, deps);
    if (folded) return folded;
    // Refused (its run started meanwhile): sent as usual, against the thread as it is now, saying why (`foldRefused`).
    if (refused !== undefined) {
      foldRefused = refused;
      projection = await getThreadProjectionOverWs(token, threadId, deps);
    }
  }
  let plan = followUpPlan(projection, deps); // check before any upload
  if (deps.dryRun) {
    return { dryRun: true, ...modelToggles(deps), modelSelection: plan.modelSelection ?? plan.current, dispatchMode: plan.dispatchMode.type };
  }
  const uploaded = deps.attachments?.length
    ? await (deps.uploadAttachments ?? uploadAttachments)(token, deps.attachments, deps)
    : [];
  let command;
  let result;
  try {
    // Uploads can take a while: the run seen above may have ended (or started) since, and the dispatch
    // mode (and the run a steer targets) must match the thread as it is now.
    if (uploaded.length) {
      projection = await getThreadProjectionOverWs(token, threadId, deps);
      plan = followUpPlan(projection, deps);
    }
    command = buildMessageDispatchCommand({ threadId, promptText, projection, attachments: uploaded, modelSelection: plan.modelSelection });
    // Before dispatch, so the watcher never sees the message without knowing who sent it.
    deps.beforeDispatch?.(command.messageId);
    result = await dispatchOrchestrationCommand(token, command, deps);
  } catch (e) {
    await discardAttachments(token, uploaded, deps);
    throw e;
  }
  const { queued, mode } = plan;
  return {
    ...(uploaded.length ? { attachments: summarizeAttachments(uploaded) } : {}),
    messageId: command.messageId,
    commandId: command.commandId,
    queued,
    followUpMode: mode,
    ...modelToggles(deps),
    dispatchMode: command.dispatchMode.type,
    ...(foldRefused !== null ? { foldRefused } : {}),
    ...result,
  };
}
