import { oneLine } from "../../text.js";
import { redactSecrets } from "../../redact.js";
import { filterByRole, roleFields, roleWants } from "../../read-role.js";
import { DEFAULT_APPROVAL_DECISIONS } from "../../request-guard.js";
import { riskHint } from "../../wake/risk-hint.js";
import { userMessageText } from "./feed.js";
import { isoFromSec } from "./helpers.js";

/**
 * `read` for a Codex thread: its user and agent messages (and with `--steps`, its commands and file edits) from
 * `thread/turns/list`, newer than the bot's read position, plus its state and what it is waiting on. Built
 * defensively from the daemon's items: an unknown item type (its `reasoning` included: the agent's thinking is never
 * shown) is skipped, text is passed through redactSecrets, a user's then cut at USER_TEXT_MAX and a step's title at
 * one line (so a cut never leaves part of a secret the redaction would have caught whole); an agent's message is kept
 * whole, as T3's and Claude Code's are, and if the turns can't be read as expected the view
 * falls back to the session's last agent message (from the registry). The read position is the id of the last
 * item read, with its turn's start time as a fallback when that item is gone (the thread was rolled back).
 */

export const USER_TEXT_MAX = 600;
const STEP_MAX = 100;

const cut = (s, max = Infinity) => {
  const t = redactSecrets(String(s ?? "").trim());
  return t.length > max ? { text: `${t.slice(0, max)}…`, truncated: true } : { text: t };
};

/** A step's one-line title, or null for an item that isn't one. */
function stepOf(item) {
  switch (item?.type) {
    case "commandExecution":
      return { step: oneLine(redactSecrets(item.command ?? "command"), STEP_MAX), ...(item.status && item.status !== "completed" ? { status: item.status } : {}) };
    case "fileChange": {
      const paths = (item.changes ?? []).map((c) => c?.path).filter((p) => typeof p === "string");
      return { step: oneLine(redactSecrets(`edit ${paths.join(", ") || "files"}`), STEP_MAX), ...(item.status && item.status !== "completed" ? { status: item.status } : {}) };
    }
    case "mcpToolCall":
      return { step: oneLine(redactSecrets(`tool ${[item.server, item.tool].filter(Boolean).join(".")}`), STEP_MAX) };
    case "webSearch":
      return { step: oneLine(redactSecrets(`web ${item.query ?? ""}`), STEP_MAX) };
    default:
      return null;
  }
}

/**
 * The thread's items oldest first, as `read` entries with the id each is found by.
 * @param {object[]} turns oldest first
 * @param {{ steps?: boolean, sent?: { messages: Map<string, string>, messageKinds?: Map<string, string> } }} opts
 */
export function readEntries(turns, { steps = false, sent } = {}) {
  const out = [];
  for (const turn of turns) {
    const at = isoFromSec(turn?.startedAt);
    const items = Array.isArray(turn?.items) ? turn.items : [];
    for (const item of items) {
      if (!item || typeof item.id !== "string") continue;
      if (item.type === "userMessage") {
        const { text, truncated } = cut(userMessageText(item), USER_TEXT_MAX);
        const nudge = sent?.messageKinds?.get(item.clientId) === "nudge";
        const from = nudge ? "watcher" : ((typeof item.clientId === "string" && sent?.messages?.get(item.clientId)) || "user");
        out.push({ id: item.id, turnAt: at, entry: { role: "user", from, at, text, ...(nudge ? { nudge: true } : {}), ...(truncated ? { truncated: true } : {}) } });
      } else if (item.type === "agentMessage") {
        if (typeof item.text !== "string" || !item.text.trim()) continue;
        out.push({ id: item.id, turnAt: at, entry: { role: "assistant", at: isoFromSec(turn.completedAt) ?? at, text: cut(item.text).text, ...(turn.status === "inProgress" ? { streaming: true } : {}) } });
      } else if (steps) {
        const s = stepOf(item);
        if (s) out.push({ id: item.id, turnAt: at, entry: s });
      }
    }
  }
  return out;
}

/** What the session waits on (its pending approval, from the registry); `requests.pending` too. */
export function waitingOf(rec) {
  const a = rec?.activity?.approval;
  if (!a) return [];
  return [
    {
      type: "approval",
      requestId: a.id,
      kind: a.kind,
      ...(a.detail ? { detail: a.detail } : {}),
      decisions: [...DEFAULT_APPROVAL_DECISIONS],
      ...riskHint({ kind: a.kind, text: a.detail ?? "" }),
    },
  ];
}

/**
 * The `read` view and the next read position.
 * @param {{ turns: object[], rec: object, status: object, cursor?: object, last?: number, all?: boolean, steps?: boolean, role?: string,
 *   sent?: object }} input `turns` oldest first; `status` the view's status fields
 */
export function buildCodexReadView({ turns, rec, status, cursor, last, all, steps, role = "all", sent }) {
  let entries = null;
  try {
    if (Array.isArray(turns)) entries = readEntries(turns, { steps, sent });
  } catch {
    entries = null;
  }
  const waiting = waitingOf(rec);
  if (!entries) {
    const m = rec?.activity?.messages?.at(-1);
    const items = m && roleWants(role, "assistant") ? [{ role: "assistant", at: m.at, text: cut(m.text).text }] : [];
    return { view: { ...status, mode: "last message (the thread's turns could not be read)", ...roleFields(role, 0), count: items.length, items, waiting }, cursor: cursor ?? null };
  }
  let selected;
  let mode;
  if (all) {
    selected = entries;
    mode = "all";
  } else if (last != null) {
    // What `--last` counts: the messages of the asked role (lib/read-role.js).
    const messages = entries.filter((e) => e.entry.role && roleWants(role, e.entry.role));
    const first = last > 0 ? messages[Math.max(0, messages.length - last)] : undefined;
    selected = first ? entries.slice(entries.indexOf(first)) : [];
    mode = "last";
  } else {
    const at = entries.findIndex((e) => e.id === cursor?.itemId);
    const since = Date.parse(cursor?.itemAt ?? "");
    if (at >= 0) selected = entries.slice(at + 1);
    else if (Number.isFinite(since)) selected = entries.filter((e) => !(Date.parse(e.turnAt ?? "") < since));
    else selected = entries;
    mode = cursor ? "new" : "new (first read)";
  }
  // The position stops before a turn still running, so its final text is shown next time.
  let next = cursor ?? null;
  for (const e of entries) {
    if (e.entry.streaming || e.entry.status === "inProgress") break;
    next = { itemId: e.id, ...(e.turnAt ? { itemAt: e.turnAt } : {}) };
  }
  const { kept, hidden } = filterByRole(selected, (e) => e.entry.role ?? null, role);
  const items = kept.map((e) => e.entry);
  return { view: { ...status, mode, ...roleFields(role, hidden), count: items.filter((e) => e.role).length, items, waiting }, cursor: next };
}
