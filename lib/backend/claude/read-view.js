import { promptDigest } from "../../sessions/hook-events.js";
import { sessionPromptCount, sessionPromptId } from "../../sessions/session-feed.js";
import { awaitingFromProjection } from "../../thread-attention.js";
import { filterByRole, roleFields, roleWants } from "../../read-role.js";
import { riskHint } from "../../wake/risk-hint.js";
import { agentActivity, waitsOnPermission } from "./agents.js";
import { BACKEND } from "./sessions.js";
import { readTranscript } from "./transcript.js";

/**
 * The `read` view of a Claude Code session (lib/cli/commands/read.js prints it), in the fields T3's has: the run
 * `state`, `settled`, `archived`, `model`, `instance`, `worktreePath`, the messages since the bot's last read
 * (`items`), what the session waits on (`waiting`), `awaiting`, plus `session` (how to open it). Messages come
 * from the transcript (lib/backend/claude/transcript.js); if it can't be read, the last message the hooks
 * reported stands in (`fallback: true`).
 */

const USER_TEXT_MAX = 600;

function cut(text, max) {
  const s = String(text ?? "");
  return s.length > max ? { text: `${s.slice(0, max)}…`, truncated: true } : { text: s, truncated: false };
}

/**
 * Who wrote each user message: the bot whose sent log has its id (the prompt's digest, numbered as the session
 * numbers repeats: lib/sessions/session-feed.js sessionPromptId), else the user. The numbers are the session's
 * own: the transcript read may start after earlier prompts of the same text (its tail only, or a rewind took them
 * off the branch), so its prompts of a text are taken as the last ones the session counted.
 */
function authors(items, sent, rec) {
  // The digest of the prompt as sent (the item's text is redacted, which would change it).
  const digestOf = (item) => item.digest ?? promptDigest(item.text);
  const shown = new Map();
  for (const item of items) if (item.kind === "user") shown.set(digestOf(item), (shown.get(digestOf(item)) ?? 0) + 1);
  const seen = new Map();
  const out = new Map();
  for (const item of items) {
    if (item.kind !== "user") continue;
    const digest = digestOf(item);
    const i = (seen.get(digest) ?? 0) + 1;
    seen.set(digest, i);
    const before = Math.max(0, sessionPromptCount(rec, digest) - shown.get(digest));
    out.set(item.id, sent?.messages?.get(sessionPromptId(digest, before + i)) ?? "user");
  }
  return out;
}

function entry(item, from) {
  if (item.kind === "user") {
    const { text, truncated } = cut(item.text, USER_TEXT_MAX);
    return { role: "user", from: from.get(item.id) ?? "user", at: item.at, text, ...(truncated ? { truncated: true } : {}) };
  }
  if (item.kind === "assistant") return { role: "assistant", at: item.at, text: item.text.trim() };
  return { step: item.title };
}

/** The run state as `read` shows it: the live process first, else how the last turn ended. */
function runState(rec, agent) {
  const activity = agentActivity(agent);
  if (activity === "busy") return "running";
  if (activity === "waiting") return "waiting";
  return rec.activity?.runStatus && rec.activity.runStatus !== "running" ? rec.activity.runStatus : "idle";
}

/** What the session waits on: a permission prompt, answered by the user in the session (never through here). */
function waitingOn(rec, agent) {
  if (agentActivity(agent) !== "waiting") return [];
  const approval = rec.activity?.approval;
  const open = rec.open ?? (agent?.id ? `claude attach ${agent.id}` : "claude agents");
  if (!waitsOnPermission(agent) && !approval) {
    return [{ type: "input", detail: agent?.waitingFor ?? "input needed", answerable: false, answerIn: open }];
  }
  const detail = approval?.detail ?? null;
  const risk = riskHint({ kind: approval?.kind ?? "other", text: detail ?? "" });
  return [
    {
      type: "approval",
      requestId: approval?.id ?? null,
      kind: approval?.kind ?? "other",
      ...(detail ? { detail } : {}),
      decisions: [],
      answerable: false,
      answerIn: open,
      ...risk,
    },
  ];
}

/**
 * The view and the next read position.
 * @param {object} rec the session's registry record
 * @param {object | null} agent its `claude agents` entry
 * @param {{ cursor?: object, sent?: object, last?: number, all?: boolean, steps?: boolean, role?: string, model?: string | null,
 *   configDir?: string, file?: string }} opts
 */
export function buildSessionReadView(rec, agent, { cursor, sent, last, all, steps, role = "all", model = null, configDir, file } = {}) {
  const read = readTranscript({ sessionId: rec.sessionId, cwd: rec.worktree, steps: Boolean(steps), configDir, file });
  let items = read?.items ?? [];
  const fallback = !items.some((i) => i.kind === "user" || i.kind === "assistant");
  if (fallback) {
    const m = rec.activity?.messages?.at(-1);
    items = m ? [{ kind: "assistant", id: `hook:${m.runId}`, at: m.at, text: m.text }] : [];
  }
  const from = authors(items, sent, rec);
  const allMessages = items.filter((i) => i.kind !== "step");
  // What `--last` counts: the messages of the asked role (lib/read-role.js).
  const messages = allMessages.filter((i) => roleWants(role, i.kind));
  let selected;
  let mode;
  if (all) {
    selected = items;
    mode = "all";
  } else if (last != null) {
    const first = messages[Math.max(0, messages.length - last)];
    selected = first ? items.slice(items.indexOf(first)) : [];
    mode = "last";
  } else {
    const at = cursor?.itemId ? items.findIndex((i) => i.id === cursor.itemId) : -1;
    const since = Date.parse(cursor?.itemAt ?? "");
    if (at >= 0) selected = items.slice(at + 1);
    else if (Number.isFinite(since)) selected = items.filter((i) => Date.parse(i.at ?? "") > since);
    else selected = items;
    mode = cursor ? "new" : "new (first read)";
  }
  const newest = items.at(-1);
  const next = newest ? { itemId: newest.id, ...(newest.at ? { itemAt: newest.at } : {}) } : (cursor ?? null);
  const state = runState(rec, agent);
  const waiting = waitingOn(rec, agent);
  // thread-attention.js reads T3's projection shape: the messages, newest last.
  const projection = { visibleTurnItems: allMessages.map((i) => ({ item: { type: i.kind === "user" ? "user_message" : "assistant_message", text: i.text } })) };
  const awaiting = awaitingFromProjection(projection, { state, waiting });
  const { kept, hidden } = filterByRole(selected, (i) => (i.kind === "step" ? null : i.kind), role);
  const entries = kept.map((i) => entry(i, from));
  const view = {
    title: rec.name ?? null,
    state,
    settled: rec.settledAt != null,
    archived: rec.archivedAt != null,
    model,
    instance: BACKEND,
    ...(rec.worktree ? { worktreePath: rec.worktree } : {}),
    ...(awaiting ?? {}),
    mode,
    ...roleFields(role, hidden),
    count: entries.filter((e) => e.role).length,
    items: entries,
    waiting,
    ...(fallback ? { fallback: true, note: "The session's transcript could not be read: this is the last message its hooks reported." } : {}),
    session: { sessionId: rec.sessionId, id: agent?.id ?? null, state: rec.state, live: agentActivity(agent) !== "stopped", open: rec.open ?? null },
  };
  return { view, cursor: next };
}
