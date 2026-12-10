import { randomUUID } from "node:crypto";
import { dispatchOrchestrationCommand, findActiveRun, getThreadProjectionOverWs } from "./thread-control.js";
import { newCommandId } from "./ws-rpc.js";
import { requestThread, viaHelper } from "./helper-requests.js";
import { botTitle } from "../../thread-title.js";
import { SNOOZE_INDEFINITE_UNTIL } from "../../thread-snooze.js";
import { codedError } from "../../coded-error.js";

/**
 * Thread management commands, built exactly as T3's own web client sends them
 * (apps/web EnvironmentCommands in the bundled client, server v0.1.0):
 * - settle / archive / unarchive: `{ type, commandId, threadId }` (settledAt left to the server)
 * - unsettle: `{ type, commandId, threadId, reason: "user" }`
 * - snooze: `{ type, commandId, threadId, snoozedUntil }`; unsnooze: `{ type, commandId, threadId, reason: "user" }`
 * - rename: `thread.metadata.update` with only `title`
 * - fork: `thread.fork` from a run, new thread id is a fresh UUID, title defaults to "<title> fork"
 * - model: `thread.model-selection.set` (the server advertises serverResolvedCommandContext, so the
 *   client sends this even when the provider instance changes)
 * - answer / approve: `runtime-request.respond` with `answers` or `decision`
 */

const APPROVAL_DECISIONS = ["accept", "acceptForSession", "acceptAlways", "decline", "cancel"];

export function buildSimpleThreadCommand(type, threadId) {
  return { type, commandId: newCommandId(), threadId };
}

export function buildSettleCommand(threadId) {
  return buildSimpleThreadCommand("thread.settle", threadId);
}

export function buildUnsettleCommand(threadId) {
  return { type: "thread.unsettle", commandId: newCommandId(), threadId, reason: "user" };
}

export function buildArchiveCommand(threadId) {
  return buildSimpleThreadCommand("thread.archive", threadId);
}

export function buildUnarchiveCommand(threadId) {
  return buildSimpleThreadCommand("thread.unarchive", threadId);
}

/** No wake time (SNOOZE_INDEFINITE_UNTIL, lib/thread-snooze.js): snoozed until it is unsnoozed. */
export function buildSnoozeCommand(threadId, snoozedUntil = SNOOZE_INDEFINITE_UNTIL) {
  return { type: "thread.snooze", commandId: newCommandId(), threadId, snoozedUntil };
}

export function buildUnsnoozeCommand(threadId) {
  return { type: "thread.unsnooze", commandId: newCommandId(), threadId, reason: "user" };
}

export function buildRenameCommand(threadId, title) {
  const trimmed = String(title ?? "").trim();
  if (!trimmed) throw new Error("rename requires a non-empty --title");
  return { type: "thread.metadata.update", commandId: newCommandId(), threadId, title: trimmed };
}

export function buildForkCommand({ sourceThreadId, runId, title, targetThreadId = randomUUID() }) {
  return {
    type: "thread.fork",
    commandId: newCommandId(),
    createdBy: "user",
    creationSource: "web",
    sourceThreadId,
    targetThreadId,
    sourcePoint: { type: "run", runId },
    ...(title === undefined ? {} : { title }),
  };
}

export function buildModelSelectionCommand(threadId, modelSelection) {
  return { type: "thread.model-selection.set", commandId: newCommandId(), threadId, modelSelection };
}

export function buildApprovalResponseCommand({ threadId, requestId, decision }) {
  return { type: "runtime-request.respond", commandId: newCommandId(), threadId, requestId, decision };
}

export function buildUserInputResponseCommand({ threadId, requestId, answers }) {
  return { type: "runtime-request.respond", commandId: newCommandId(), threadId, requestId, answers };
}

/** Same rule as T3: `settledAt` set or an explicit "settled" override. */
export function isThreadSettled(thread) {
  return Boolean(thread) && (thread.settledAt != null || thread.settledOverride === "settled");
}

const FORKABLE_RUN_STATUSES = new Set(["completed", "interrupted", "failed", "cancelled"]);

/** Latest finished run (what "fork from the last response" means in the UI). */
export function latestForkableRun(projection) {
  const runs = [...(projection?.runs ?? [])].sort((a, b) => (b.ordinal ?? 0) - (a.ordinal ?? 0));
  return runs.find((r) => FORKABLE_RUN_STATUSES.has(r.status)) ?? null;
}

export function pendingRuntimeRequests(projection) {
  return (projection?.runtimeRequests ?? []).filter((r) => r.status === "pending");
}

/** The turn item that carries a request's questions or approval detail. */
export function requestTurnItem(projection, requestId) {
  return (projection?.turnItems ?? []).find(
    (it) => it.requestId === requestId && (it.type === "user_input_request" || it.type === "approval_request"),
  );
}

const isQuestionRequest = (r) => r.kind === "user_input";

/** Error for a request that was resolved (by the user in the app, or anyone) before we sent. */
export function alreadyAnsweredError(request, want) {
  const what = want === "question" ? "question" : "approval request";
  const how = request.decision ? ` (${request.decision})` : "";
  const when = request.resolvedAt ? ` at ${request.resolvedAt}` : "";
  const status = request.status === "resolved" ? "already answered" : `already ${request.status}`;
  // The id is left out of the text: T3 request ids run to ~300 characters.
  return codedError(`Already answered: the ${what} was ${status}${how}${when}. Nothing was sent; run read to see what happened.`, "already-answered", { requestId: request.id });
}

/** The newest non-pending request of the wanted kind (what "the question" most likely meant). */
function latestClosedRequest(projection, want) {
  const closed = (projection?.runtimeRequests ?? []).filter(
    (r) => r.status !== "pending" && (want === "question" ? isQuestionRequest(r) : !isQuestionRequest(r)),
  );
  return closed.sort((a, b) => Date.parse(b.resolvedAt ?? b.createdAt ?? 0) - Date.parse(a.resolvedAt ?? a.createdAt ?? 0))[0];
}

/**
 * Pick the pending request to respond to.
 * @param {"question"|"approval"} want
 */
export function selectPendingRequest(projection, { requestId, want }) {
  const pending = pendingRuntimeRequests(projection);
  const isQuestion = isQuestionRequest;
  const matches = pending.filter((r) => (want === "question" ? isQuestion(r) : !isQuestion(r)));
  if (requestId) {
    const exact = pending.find((r) => r.id === requestId);
    if (!exact) {
      const known = (projection?.runtimeRequests ?? []).find((r) => r.id === requestId);
      if (known) throw alreadyAnsweredError(known, want);
      throw new Error(`No pending request ${requestId} on this thread`);
    }
    if (!matches.includes(exact)) {
      throw new Error(
        want === "question"
          ? `Request ${requestId} is an approval (${exact.kind}); use the approve command`
          : `Request ${requestId} is a question; use the answer command`,
      );
    }
    return exact;
  }
  if (matches.length === 0) {
    const other = pending.length > 0;
    const closed = other ? undefined : latestClosedRequest(projection, want);
    if (closed) throw alreadyAnsweredError(closed, want);
    throw new Error(
      want === "question"
        ? `Thread has no pending question${other ? " (it is waiting on an approval; use approve)" : ""}`
        : `Thread has no pending approval${other ? " (it is waiting on a question; use answer)" : ""}`,
    );
  }
  if (matches.length > 1) {
    throw new Error(
      `Thread has ${matches.length} pending ${want}s; pass --request <id> (${matches.map((r) => r.id).join(", ")})`,
    );
  }
  return matches[0];
}

function optionKey(option) {
  return option.value ?? option.label;
}

function matchOption(question, text) {
  const t = String(text).trim().toLowerCase();
  return (question.options ?? []).find(
    (o) => String(optionKey(o)).toLowerCase() === t || String(o.label).toLowerCase() === t,
  );
}

function resolveOne(question, raw) {
  if (question.multiSelect) {
    const parts = Array.isArray(raw) ? raw : [raw];
    const out = [];
    for (const p of parts) {
      const opt = matchOption(question, p);
      if (opt) out.push(optionKey(opt));
      else if (question.allowCustomAnswer === false) {
        throw new Error(`"${p}" is not an option for question ${question.id}`);
      } else {
        // A custom answer replaces the selection, as in the UI.
        return String(p);
      }
    }
    if (out.length === 0) throw new Error(`No answer for question ${question.id}`);
    return [...new Set(out)];
  }
  if (Array.isArray(raw)) {
    if (raw.length !== 1) throw new Error(`Question ${question.id} takes one answer`);
    raw = raw[0];
  }
  const opt = matchOption(question, raw);
  if (opt) return optionKey(opt);
  if (question.allowCustomAnswer === false) {
    const choices = (question.options ?? []).map((o) => o.label).join(" | ");
    throw new Error(`"${raw}" is not an option for question ${question.id} (${choices})`);
  }
  const text = String(raw);
  if (question.initialAnswer === undefined && text.trim() === "") {
    throw new Error(`Empty answer for question ${question.id}`);
  }
  return text;
}

/**
 * Build the `answers` record the UI sends: question id -> option value (or label) or custom text;
 * an array for multi-select. Every question must be answered (the UI refuses partial answers).
 * @param {object[]} questions
 * @param {{ answer?: string, answers?: Record<string, string|string[]> }} input
 *   `answers` may be keyed by question id, header, or 1-based index.
 */
export function buildAnswers(questions, { answer, answers }) {
  if (!Array.isArray(questions) || questions.length === 0) {
    throw new Error("Could not find the questions for this request");
  }
  if (answer !== undefined && answers !== undefined) throw new Error("use --answer or --answers, not both");
  const byQuestion = new Map();
  if (answer !== undefined) {
    if (questions.length !== 1) {
      throw new Error(
        `This request has ${questions.length} questions; pass --answers '{"<id>": "..."}' (ids: ${questions.map((q) => q.id).join(", ")})`,
      );
    }
    byQuestion.set(questions[0].id, answer);
  } else if (answers && typeof answers === "object") {
    for (const [key, value] of Object.entries(answers)) {
      const q =
        questions.find((x) => x.id === key) ??
        questions.find((x) => String(x.header).toLowerCase() === key.toLowerCase()) ??
        (/^\d+$/.test(key) ? questions[Number(key) - 1] : undefined);
      if (!q) throw new Error(`Unknown question "${key}" (ids: ${questions.map((x) => x.id).join(", ")})`);
      byQuestion.set(q.id, value);
    }
  } else {
    throw new Error("answer requires --answer <text> or --answers <json>");
  }
  const out = {};
  for (const q of questions) {
    if (!byQuestion.has(q.id)) throw new Error(`Missing answer for question ${q.id} ("${q.question}")`);
    out[q.id] = resolveOne(q, byQuestion.get(q.id));
  }
  return out;
}

/** Between turns only: no active run and nothing waiting on an answer. */
export function assertBetweenTurns(projection, action) {
  const active = findActiveRun(projection);
  if (active) {
    throw new Error(`Cannot ${action} while a turn is running (run ${active.id}, ${active.status}); wait or interrupt first`);
  }
  const pending = pendingRuntimeRequests(projection);
  if (pending.length > 0) {
    throw new Error(`Cannot ${action} while the thread is waiting on ${pending[0].kind === "user_input" ? "a question" : "an approval"}`);
  }
}

export async function dispatchSimple(token, command, deps = {}) {
  const result = await dispatchOrchestrationCommand(token, command, deps);
  return { commandId: command.commandId, ...result };
}

export async function forkThread(token, { threadId, runId, title, shellTitle, botName }, deps = {}) {
  const projection = await getThreadProjectionOverWs(token, threadId, deps);
  const run = runId ? (projection.runs ?? []).find((r) => r.id === runId) : latestForkableRun(projection);
  if (!run) throw new Error(runId ? `Run ${runId} not found on thread ${threadId}` : "Thread has no finished run to fork from");
  const baseTitle = shellTitle ?? projection.thread?.title ?? "Thread";
  const command = buildForkCommand({
    sourceThreadId: threadId,
    runId: run.id,
    title: botTitle(botName, title ?? `${baseTitle} fork`),
  });
  const result = await dispatchOrchestrationCommand(token, command, deps);
  return { forkThreadId: command.targetThreadId, runId: run.id, title: command.title, ...result };
}

export async function setThreadModel(token, { threadId, modelSelection }, deps = {}) {
  const projection = await getThreadProjectionOverWs(token, threadId, deps);
  assertBetweenTurns(projection, "switch model");
  const command = buildModelSelectionCommand(threadId, modelSelection);
  const result = await dispatchOrchestrationCommand(token, command, deps);
  return {
    previous: projection.thread?.modelSelection ?? null,
    modelSelection,
    ...result,
  };
}

const SERVER_NOT_PENDING_RE = /Runtime request .*? is (resolved|cancelled|expired)/;
/** T3's refusal of an answer to a request whose provider session it no longer has. */
const PROVIDER_SESSION_GONE_RE = /Provider session \S+ was not found/i;

/**
 * Re-read the thread right before sending and send only if the request is still pending; the
 * user may have answered it in the app since the first look. The server's own "is resolved"
 * rejection (a race inside the last moment) is reported the same way. `beforeDispatch()` runs (and may throw) just
 * before the answer goes out (the command's takeover check).
 */
async function respondIfStillPending(token, { threadId, request, want, command, beforeDispatch }, deps) {
  const fresh = await getThreadProjectionOverWs(token, threadId, deps);
  const now = (fresh?.runtimeRequests ?? []).find((r) => r.id === request.id);
  if (!now) throw new Error(`Request ${request.id} is no longer on this thread; nothing was sent`);
  if (now.status !== "pending") throw alreadyAnsweredError(now, want);
  beforeDispatch?.();
  try {
    return await dispatchOrchestrationCommand(token, command, deps);
  } catch (e) {
    // Lost the race in the last moment? Look once more (the error text may be cut short).
    const after = await getThreadProjectionOverWs(token, threadId, deps).catch(() => null);
    const closed = (after?.runtimeRequests ?? []).find((r) => r.id === request.id && r.status !== "pending");
    if (closed) throw alreadyAnsweredError(closed, want);
    const m = String(e?.message ?? e).match(SERVER_NOT_PENDING_RE);
    if (m) throw alreadyAnsweredError({ ...now, status: m[1], resolvedAt: undefined }, want);
    // The provider session that asked is gone: no answer can reach it (settle clears such a request, settle-orphaned.js).
    if (PROVIDER_SESSION_GONE_RE.test(String(e?.message ?? e))) {
      e.message = `${e.message} (the agent that asked is gone, so this ${want === "question" ? "question" : "approval"} can't be answered: settle the thread, which clears it, or archive it)`;
      e.code = "provider-session-gone";
    }
    throw e;
  }
}

/** `answer` (and `approve`): on the thread, or on the delegated helper that has the request (`helperThreadId`; requestThread). */
export async function answerThreadQuestion(token, { threadId: asked, requestId, answer, answers, beforeDispatch }, deps = {}) {
  const { threadId, projection } = await requestThread(token, asked, { requestId, want: "question" }, deps);
  const request = selectPendingRequest(projection, { requestId, want: "question" });
  if (request.responseCapability?.type === "not_resumable") {
    throw new Error(`Question ${request.id} cannot be answered: ${request.responseCapability.reason}`);
  }
  const item = requestTurnItem(projection, request.id);
  const built = buildAnswers(item?.questions, { answer, answers });
  const command = buildUserInputResponseCommand({ threadId, requestId: request.id, answers: built });
  const result = await respondIfStillPending(token, { threadId, request, want: "question", command, beforeDispatch }, deps);
  return { requestId: request.id, answers: built, ...result, ...viaHelper(asked, threadId) };
}

/**
 * `approve --all`: the same decision for every approval the thread has pending (several asked for close together, as a
 * pooled approval wake lists them), oldest first, each re-checked right before it is sent. One already answered
 * meanwhile is skipped (`skipped`); any other failure stops there, reporting what was answered before it.
 */
async function respondToAllApprovals(token, { threadId: asked, decision, beforeDispatch }, deps) {
  const { threadId, projection } = await requestThread(token, asked, { want: "approval", any: true }, deps);
  const pending = pendingRuntimeRequests(projection)
    .filter((r) => !isQuestionRequest(r))
    .sort((a, b) => (Date.parse(a.createdAt ?? "") || 0) - (Date.parse(b.createdAt ?? "") || 0));
  if (!pending.length) return respondToApproval(token, { threadId, decision, beforeDispatch }, deps);
  const answered = [];
  const skipped = [];
  for (const request of pending) {
    try {
      // Each one checked again right before it goes out: the user may take the thread over partway through.
      const one = await respondToApproval(token, { threadId, requestId: request.id, decision, beforeDispatch }, deps);
      answered.push(one);
    } catch (e) {
      if (e?.code === "already-answered") {
        skipped.push(request.id);
        continue;
      }
      if (answered.length) e.message = `${e.message} (answered before it: ${answered.map((a) => a.requestId).join(", ")})`;
      throw e;
    }
  }
  if (!answered.length) throw alreadyAnsweredError(pending[0], "approval");
  return { requestId: answered[0].requestId, requestIds: answered.map((a) => a.requestId), decision, answered: answered.length, ...(skipped.length ? { skipped } : {}), ...viaHelper(asked, threadId) };
}

export async function respondToApproval(token, { threadId: asked, requestId, decision, all = false, beforeDispatch }, deps = {}) {
  if (!APPROVAL_DECISIONS.includes(decision)) {
    throw new Error(`approve requires --decision ${APPROVAL_DECISIONS.join("|")}`);
  }
  if (all) {
    if (requestId) throw new Error("approve takes --request <id> or --all, not both");
    return respondToAllApprovals(token, { threadId: asked, decision, beforeDispatch }, deps);
  }
  const { threadId, projection } = await requestThread(token, asked, { requestId, want: "approval" }, deps);
  const request = selectPendingRequest(projection, { requestId, want: "approval" });
  if (request.responseCapability?.type === "not_resumable") {
    throw new Error(`Approval ${request.id} cannot be answered: ${request.responseCapability.reason}`);
  }
  const item = requestTurnItem(projection, request.id);
  const offered = item?.options?.map((o) => o.decision);
  if (offered?.length && !offered.includes(decision)) {
    throw new Error(`Decision "${decision}" is not offered for this request (${offered.join(", ")})`);
  }
  const command = buildApprovalResponseCommand({ threadId, requestId: request.id, decision });
  const result = await respondIfStillPending(token, { threadId, request, want: "approval", command, beforeDispatch }, deps);
  return { requestId: request.id, kind: request.kind, decision, ...result, ...viaHelper(asked, threadId) };
}
