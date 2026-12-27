import { selectedToggles } from "./manifest.js";
import { oneLine } from "../../text.js";
import { DEFAULT_APPROVAL_DECISIONS } from "../../request-guard.js";
import { findActiveRun } from "./thread-control.js";
import { isThreadSettled, pendingRuntimeRequests, requestTurnItem } from "./thread-manage.js";
import { blockingRequests, orphanedRequests } from "./settle-orphaned.js";
import { snoozeFields } from "../../thread-snooze.js";
import { approvalTexts, riskHint } from "../../wake/risk-hint.js";
import { awaitingFromProjection } from "../../thread-attention.js";
import { runLimitStop } from "../../wake/run-status.js";
import { filterByRole, roleFields, roleWants } from "../../read-role.js";
import { helperBlock } from "../../wake/helpers.js";
import { botOfMessage } from "../../takeover.js";

/**
 * `read <thread>`: a small view of a thread instead of its ~170 KB snapshot.
 * Only user/assistant messages (and, with --steps, tool step titles) newer than this bot's
 * stored read position, plus status and whatever the thread is waiting on.
 */

/** Long user prompts (often the bot's own) are cut; assistant text is kept whole. */
export const USER_TEXT_MAX = 600;
export const STEP_TITLE_MAX = 100;
const MESSAGE_TYPES = new Set(["user_message", "assistant_message"]);
export const STEP_TYPES = new Set([
  "command_execution",
  "dynamic_tool",
  "mcp_tool_call",
  "file_change",
  "file_search",
  "web_search",
  "subagent",
]);

function cut(text, max) {
  const s = String(text ?? "").replace(/^﻿/, "");
  return s.length > max ? { text: `${s.slice(0, max)}…`, truncated: true } : { text: s };
}

/** A step's title as it reads in full (a command, a tool and its description, a file edited ...), not clipped. */
export function stepText(item) {
  switch (item.type) {
    case "command_execution":
      return String(item.input || item.title || "command");
    case "dynamic_tool":
    case "mcp_tool_call": {
      const desc = item.input && typeof item.input === "object" ? item.input.description : undefined;
      return [item.toolName ?? item.title ?? "tool", desc].filter(Boolean).join(": ");
    }
    case "file_change":
      return `edit ${item.fileName}`;
    case "file_search":
      return `search ${item.pattern ?? ""}`;
    case "web_search":
      return `web ${(item.patterns ?? []).join(", ")}`;
    case "subagent":
      return `subagent ${item.title ?? ""}`;
    default:
      return String(item.title ?? item.type);
  }
}

export function stepTitle(item) {
  return oneLine(stepText(item), STEP_TITLE_MAX);
}

function itemTimeMs(item) {
  const t = Date.parse(item.startedAt ?? item.updatedAt ?? "");
  return Number.isFinite(t) ? t : Infinity; // unknown time: show it rather than lose it
}

export function itemIsOpen(item) {
  return item.streaming === true || item.status === "running" || item.status === "pending" || item.status === "waiting";
}

/** Ordered items that `read` cares about, with the visible list's position. */
export function readableItems(projection, { steps = false } = {}) {
  const visible = projection?.visibleTurnItems ?? [];
  const out = [];
  for (const v of visible) {
    const item = v.item;
    if (!item) continue;
    if (MESSAGE_TYPES.has(item.type) || (steps && STEP_TYPES.has(item.type))) {
      out.push({ position: v.position, item });
    }
  }
  return out;
}

/**
 * Who sent a user message: the bot whose sent log has it (its id, or the question it answers), T3 itself for
 * non-user messages (`t3` for one T3 created on the user's behalf), otherwise "user" (typed in the T3 app; T3 marks
 * both as createdBy "user").
 */
export function messageAuthor(item, sent) {
  if (sent?.messageKinds?.get(item.messageId) === "nudge") return "watcher";
  const bot = botOfMessage(sent, item.messageId);
  if (bot) return bot;
  if (item.createdBy && item.createdBy !== "user") return item.createdBy;
  // T3's own "Continue where you left off." once a usage limit resets.
  if (item.creationSource === "server" && String(item.messageId ?? "").startsWith("limit-resume:")) return "t3";
  return "user";
}

function compactItem({ item }, sent) {
  if (item.type === "user_message") {
    const { text, truncated } = cut(item.text, USER_TEXT_MAX);
    const from = messageAuthor(item, sent);
    return {
      role: "user",
      from,
      ...(from === "watcher" ? { nudge: true } : {}),
      at: item.startedAt ?? item.updatedAt ?? null,
      text,
      ...(truncated ? { truncated: true } : {}),
    };
  }
  if (item.type === "assistant_message") {
    return {
      role: "assistant",
      at: item.completedAt ?? item.updatedAt ?? null,
      text: String(item.text ?? "").trim(),
      ...(itemIsOpen(item) ? { streaming: true } : {}),
    };
  }
  return { step: stepTitle(item), ...(item.status && item.status !== "completed" ? { status: item.status } : {}) };
}

/** Status line: run state, settled/archived (and snoozed, only while it is), model. */
export function threadStatus(projection) {
  const thread = projection?.thread ?? {};
  const active = findActiveRun(projection);
  const runs = [...(projection?.runs ?? [])].sort((a, b) => (b.ordinal ?? 0) - (a.ordinal ?? 0));
  const latest = runs[0];
  return {
    title: thread.title ?? null,
    state: active ? active.status : latest?.status ?? "idle",
    settled: isThreadSettled(thread),
    archived: thread.archivedAt != null,
    ...snoozeFields(thread),
    model: thread.modelSelection?.model ?? null,
    ...selectedToggles(thread.modelSelection),
    instance: thread.providerInstanceId ?? null,
    ...(thread.worktreePath ? { worktreePath: thread.worktreePath } : {}),
  };
}

/**
 * The contract's `requests.pending` (`send`'s open-request check): what `waitingOn` lists, narrowed to the requests
 * that block the thread and that `answer` or `approve` can still resolve. Left out: a question a plain message answers
 * (T3's `message` response capability, as `blockingRequests` has it) and one no one can answer any more (its provider
 * session gone, or not resumable: `orphanedRequests`). A question says how many it holds; an approval, the decisions it offers.
 */
export function openRequests(projection) {
  const orphaned = new Set(orphanedRequests(projection).map((r) => r.id));
  const open = new Set(blockingRequests(projection).filter((r) => !orphaned.has(r.id)).map((r) => r.id));
  return waitingOn(projection)
    .filter((w) => open.has(w.requestId))
    .map((w) =>
      w.type === "question"
        ? { type: "question", requestId: w.requestId, questions: w.questions.length }
        : { type: "approval", requestId: w.requestId, kind: w.kind, decisions: w.decisions },
    );
}

/**
 * What the thread's delegated helpers wait on (`helpers`: helper-requests.js helperProjections), as `waitingOn` lists
 * it, each with `helper` (lib/wake/helpers.js helperBlock: which helper, its runtime mode, and a warning when that is
 * narrower than the thread's). The thread's own `approve` and `answer` answer them. A provider sign-in (`auth_refresh`)
 * is the user's, so it is left out.
 */
function helperWaiting(projection, helpers) {
  return (helpers ?? []).flatMap(({ threadId, title, runtimeMode, projection: p }) => {
    const helper = helperBlock({ threadId, title, runtimeMode }, projection?.thread?.runtimeMode);
    return waitingOn(p)
      .filter((w) => w.kind !== "auth_refresh")
      .map((w) => ({ ...w, helper }));
  });
}

/** What the thread is waiting on: questions (with options) and approvals. */
function waitingOn(projection) {
  return pendingRuntimeRequests(projection).map((r) => {
    const item = requestTurnItem(projection, r.id);
    if (r.kind === "user_input") {
      return {
        type: "question",
        requestId: r.id,
        questions: (item?.questions ?? []).map((q) => ({
          id: q.id,
          header: q.header,
          question: q.question,
          options: (q.options ?? []).map((o) => o.label),
          ...(q.multiSelect ? { multiSelect: true } : {}),
          ...(q.allowCustomAnswer === false ? { customAllowed: false } : {}),
        })),
        ...(r.responseCapability?.type === "not_resumable" ? { answerable: false } : {}),
      };
    }
    return {
      type: "approval",
      requestId: r.id,
      kind: r.kind,
      ...(item?.prompt ? { detail: oneLine(item.prompt, 300) } : item?.title ? { detail: oneLine(item.title, 300) } : {}),
      decisions: item?.options?.length ? item.options.map((o) => o.decision) : [...DEFAULT_APPROVAL_DECISIONS],
      // A coarse hint (lib/wake/risk-hint.js), not a gate.
      ...riskHint({ kind: r.kind, text: approvalTexts(projection, r) }),
    };
  });
}

/**
 * The thread's latest run stopped on the account's usage limit: when it resets (the error item's
 * `failure.resetAt`), and whether T3 resumes it then (its `limitRecovery` is armed for that run).
 */
export function limitStop(projection) {
  const runs = [...(projection?.runs ?? [])].sort((a, b) => (b.ordinal ?? 0) - (a.ordinal ?? 0));
  const latest = runs[0];
  if (!latest || latest.status !== "failed") return null;
  return runLimitStop(projection, latest.id);
}

/**
 * Questions and approvals that stopped waiting since `sinceIso` (all of them when not given),
 * newest first, at most 5. `by` is the bot that answered through grokbot-dispatcher, else "user"; a request
 * T3 cancelled or let expire has no `by`.
 */
function answeredSince(projection, sinceIso, sent) {
  const since = Date.parse(sinceIso ?? "");
  return (projection?.runtimeRequests ?? [])
    .filter((r) => r.status !== "pending" && r.resolvedAt)
    .filter((r) => !Number.isFinite(since) || Date.parse(r.resolvedAt) > since)
    .sort((a, b) => Date.parse(b.resolvedAt) - Date.parse(a.resolvedAt))
    .slice(0, 5)
    .map((r) => ({
      type: r.kind === "user_input" ? "question" : "approval",
      requestId: r.id,
      status: r.status === "resolved" ? "answered" : r.status,
      resolvedAt: r.resolvedAt,
      ...(r.status === "resolved" ? { by: sent?.requests?.get(r.id) ?? "user" } : {}),
      ...(r.decision ? { decision: r.decision } : {}),
      ...(r.answers ? { answers: r.answers } : {}),
    }));
}

function latestResolvedAt(projection, prevIso) {
  let best = prevIso ?? null;
  let bestMs = Date.parse(best ?? "");
  for (const r of projection?.runtimeRequests ?? []) {
    if (r.status === "pending" || !r.resolvedAt) continue;
    const t = Date.parse(r.resolvedAt);
    if (Number.isFinite(t) && !(t <= bestMs)) {
      best = r.resolvedAt;
      bestMs = t;
    }
  }
  return best;
}

/**
 * Pure view builder.
 * @param {object} projection thread projection
 * @param {{ itemId?: string, position?: number } | undefined} cursor stored read position
 * @param {{ last?: number, all?: boolean, steps?: boolean, role?: "all" | "assistant" | "user", helpers?: object[] }} opts (`role`: lib/read-role.js;
 *   `helpers`: the thread's delegated helpers waiting, helper-requests.js helperProjections, listed in `waiting` after its own)
 * @returns {{ view: object, cursor: { itemId: string, position: number } | null }}
 */
export function buildReadView(projection, cursor, opts = {}) {
  const items = readableItems(projection, { steps: Boolean(opts.steps) });
  const role = opts.role ?? "all";
  const roleOf = (x) => (x.item.type === "user_message" ? "user" : x.item.type === "assistant_message" ? "assistant" : null);
  // What `--last` counts: the messages of the asked role.
  const messagesOnly = items.filter((x) => MESSAGE_TYPES.has(x.item.type) && roleWants(role, roleOf(x)));

  let selected;
  let mode;
  if (opts.all) {
    selected = items;
    mode = "all";
  } else if (opts.last != null) {
    // Last N messages; steps between them come along when --steps is set.
    const n = opts.last;
    const firstMsg = n > 0 ? messagesOnly[Math.max(0, messagesOnly.length - n)] : undefined;
    selected = firstMsg ? items.filter((x) => x.position >= firstMsg.position) : [];
    mode = "last";
  } else {
    const allVisible = projection?.visibleTurnItems ?? [];
    const found = cursor?.itemId ? allVisible.find((v) => v.item?.id === cursor.itemId) : undefined;
    const cursorAt = Date.parse(cursor?.itemAt ?? "");
    if (found) {
      selected = items.filter((x) => x.position > found.position);
    } else if (Number.isFinite(cursorAt)) {
      // The last-read item is gone (e.g. rolled back): positions no longer line up, so go by time.
      selected = items.filter((x) => itemTimeMs(x.item) > cursorAt);
    } else {
      const after = cursor?.position ?? -Infinity;
      selected = items.filter((x) => x.position > after);
    }
    mode = cursor ? "new" : "new (first read)";
  }

  // The cursor stops before anything still streaming, so the finished text is shown next time.
  const visible = projection?.visibleTurnItems ?? [];
  let next = cursor ?? null;
  for (const v of visible) {
    if (!v.item) continue;
    if (itemIsOpen(v.item)) break;
    const at = v.item.startedAt ?? v.item.updatedAt;
    next = { itemId: v.item.id, position: v.position, ...(at ? { itemAt: at } : {}) };
  }

  const { kept, hidden } = filterByRole(selected, roleOf, role);
  const entries = kept.map((x) => compactItem(x, opts.sent));
  const waiting = [...waitingOn(projection), ...helperWaiting(projection, opts.helpers)];
  const answered = answeredSince(projection, cursor?.readAt, opts.sent);
  // readAt is the newest resolution this read has seen, not the clock: a request answered while
  // this read was in flight resolves later than that, so the next read still reports it.
  const readAt = latestResolvedAt(projection, cursor?.readAt);
  if (next) {
    next = { ...next };
    delete next.readAt;
    if (readAt) next.readAt = readAt;
  }
  const status = threadStatus(projection);
  const limit = limitStop(projection);
  const awaiting = awaitingFromProjection(projection, { state: status.state, waiting });
  const view = {
    ...status,
    ...(limit ? { limit } : {}),
    ...(awaiting ?? {}),
    mode,
    ...roleFields(role, hidden),
    count: entries.filter((e) => e.role).length,
    items: entries,
    waiting,
    ...(answered.length ? { answered } : {}),
  };
  // A bot woken by a "waiting" notify must see at once that the wait is over.
  if (waiting.length === 0 && answered.length > 0) {
    const a = answered[0];
    view.note =
      a.status === "answered"
        ? `Nothing is waiting: the ${a.type} was already answered by ${a.by} at ${a.resolvedAt}.`
        : `Nothing is waiting: the ${a.type} was ${a.status} at ${a.resolvedAt}.`;
  }
  return { view, cursor: next };
}
