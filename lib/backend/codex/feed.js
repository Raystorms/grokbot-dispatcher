import { writeHookEvent } from "../../sessions/hook-events.js";
import { readSentLog } from "../../state/sent-log.js";
import { isRecord, updateSessions } from "../../state/session-registry.js";

/**
 * What the Codex daemon reports, as the shared session feed's events (lib/sessions/hook-events.js): this
 * backend's sessions have no hooks to run, so its watcher lane turns the daemon's live notifications (and, after
 * a (re)connect, the thread's recent turns) into the same event files a CLI's hooks drop. Then the session feed
 * (lib/sessions/session-feed.js) makes the same wakes as for any CLI session.
 *
 * - A user message (`item/completed`, type `userMessage`) is `prompt-submitted`. Its `clientId` says who sent it:
 *   one in the bot's sent log (the bot's own `clientUserMessageId`, which is its sent-prompt id) goes with its text,
 *   so its digest matches the sent log; one with a client id the bot never sent (the user's TUI) goes without
 *   text, so it is the user stepping in whatever it says; one with no client id goes with its text (the digest
 *   decides).
 * - A turn's end (`turn/completed`) is `turn-ended`, with its status as the outcome and its last agent message.
 * - An approval or question the daemon asks every client (`item/…/requestApproval`, `item/tool/requestUserInput`,
 *   …) is `approval-requested`; this backend never answers one (the user does, or the bot's `approve`), and
 *   `serverRequest/resolved` is `approval-resolved`.
 * Anything else, and every thread that is not one of this backend's sessions (Codex's own helper threads, such as
 * title generation, included), is skipped. Each source has a key (item id, turn id, request), and a session keeps
 * the keys it reported (`codex.seen` in its registry record), so a notification seen again (a replayed approval,
 * a catch-up after a reconnect) is reported once.
 */

export const BACKEND = "codex";
/** Keys kept per session: more than a catch-up reads (turns × items). */
export const SEEN_MAX = 200;

/** Server requests that wait on the user: each is an approval to the session feed. */
const ASK_KINDS = {
  "item/commandExecution/requestApproval": "command",
  execCommandApproval: "command",
  "item/fileChange/requestApproval": "file-change",
  applyPatchApproval: "file-change",
  "item/permissions/requestApproval": "other",
  "item/tool/requestUserInput": "other",
  "mcpServer/elicitation/request": "other",
};

/** The asks among them that want input rather than a decision. */
const INPUT_ASKS = new Set(["item/tool/requestUserInput", "mcpServer/elicitation/request"]);

/** Whether a server request is one the session feed reports as an approval (ASK_KINDS). */
export const isAskRequest = (method) => Object.hasOwn(ASK_KINDS, method);

const TURN_OUTCOMES = { completed: "completed", interrupted: "interrupted", failed: "failed" };

const str = (v) => (typeof v === "string" && v ? v : null);
const isoFromMs = (ms) => (Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : undefined);
const isoFromSec = (s) => (Number.isFinite(s) && s > 0 ? new Date(s * 1000).toISOString() : undefined);

/** The text a user message carries (its text parts; images and mentions have none). */
export function userMessageText(item) {
  const parts = Array.isArray(item?.content) ? item.content : [];
  return parts
    .filter((p) => p?.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n");
}

/** The turn's last agent message (its final answer when it has one). */
export function lastAgentMessage(items) {
  const agent = (Array.isArray(items) ? items : []).filter((i) => i?.type === "agentMessage" && typeof i.text === "string" && i.text.trim());
  const final = agent.filter((i) => i.phase === "final_answer");
  return (final.at(-1) ?? agent.at(-1))?.text ?? null;
}

/** A user message as a candidate event. `isBots(clientId)`: the bot sent that message. */
function userMessageEvent(item, at, isBots) {
  const id = str(item?.id);
  if (!id) return null;
  const clientId = str(item.clientId);
  const text = userMessageText(item);
  const withText = clientId === null || isBots(clientId);
  return { key: `item:${id}`, event: { event: "prompt-submitted", at, ...(withText && text ? { prompt: text } : {}) } };
}

/** A finished turn as a candidate event (none for one still running). */
function turnEndEvent(turn, at) {
  const id = str(turn?.id);
  const outcome = TURN_OUTCOMES[turn?.status];
  if (!id || !outcome) return null;
  const message = lastAgentMessage(turn.items);
  return { key: `end:${id}`, event: { event: "turn-ended", at: at ?? isoFromSec(turn.completedAt), outcome, ...(message ? { message } : {}) } };
}

/** The key of an approval request: the same request asked again (a rejoin replays it) has the same one. */
export function askKey(params) {
  return `ask:${str(params?.turnId) ?? ""}:${str(params?.itemId) ?? ""}:${str(params?.approvalId) ?? ""}`;
}

function askEvent(method, params) {
  const kind = ASK_KINDS[method];
  if (!kind) return null;
  const detail = str(params?.command) ?? str(params?.reason) ?? str(params?.grantRoot) ?? str(params?.questions?.[0]?.question) ?? str(params?.message);
  // `input`: an ask for input (a question, an elicitation), which `approve` can't answer: the user does, in the session.
  const input = INPUT_ASKS.has(method) ? { input: true } : {};
  return { key: askKey(params), event: { event: "approval-requested", at: isoFromMs(params?.startedAtMs), approval: { kind, ...input, ...(detail ? { detail } : {}) } } };
}

/**
 * The candidate events for one daemon notification (`isBots` as above). Returns [] for anything this feed skips.
 * @returns {{ sessionId: string, candidates: { key: string, event: object }[] } | null}
 */
export function notificationEvents(method, params, isBots) {
  const sessionId = str(params?.threadId);
  if (!sessionId) return null;
  if (method === "item/completed" && params.item?.type === "userMessage") {
    const c = userMessageEvent(params.item, isoFromMs(params.completedAtMs), isBots);
    return c ? { sessionId, candidates: [c] } : null;
  }
  if (method === "turn/completed") {
    const c = turnEndEvent(params.turn, isoFromSec(params.turn?.completedAt));
    return c ? { sessionId, candidates: [c] } : null;
  }
  return null;
}

/** The candidate event for a server request that asks the user (null for any other request). */
export function requestEvents(method, params) {
  const sessionId = str(params?.threadId);
  const c = sessionId ? askEvent(method, params) : null;
  return c ? { sessionId, candidates: [c] } : null;
}

/** The approval with `key` was answered. */
export function resolvedEvents(sessionId, key) {
  return { sessionId, candidates: [{ key: `done:${key}`, event: { event: "approval-resolved" } }] };
}

/**
 * The candidate events for a thread's recent turns (`thread/turns/list`, oldest first), as a catch-up after the
 * feed (re)subscribes: what it may have missed meanwhile. Turns are read in the summary view: their user messages
 * and final agent message.
 */
export function turnsEvents(sessionId, turns, isBots) {
  const candidates = [];
  for (const turn of turns ?? []) {
    const at = isoFromSec(turn?.startedAt);
    for (const item of turn?.items ?? []) {
      if (item?.type !== "userMessage") continue;
      const c = userMessageEvent(item, at, isBots);
      if (c) candidates.push(c);
    }
    const end = turnEndEvent(turn);
    if (end) candidates.push(end);
  }
  return { sessionId, candidates };
}

/** Whether `clientId` is one of the bot's sent messages for the session (its sent log). */
export function sentBy(rec, clientId, deps = {}) {
  return (readSentLog(rec.bot, deps).threads[rec.threadId]?.messages ?? []).includes(clientId);
}

/**
 * Report the candidates for one of this backend's sessions that it hasn't reported yet: each becomes an event file
 * in the backend's inbox, written under the registry's lock with its key kept, so it goes out once. A session the
 * registry doesn't have (a helper thread, another client's thread), or one stopped, gets nothing.
 * @param {{ sessionId: string, candidates: { key: string, event: object }[] } | null} batch
 * @returns {number} events written
 */
export function report(batch, deps = {}) {
  if (!batch?.candidates?.length) return 0;
  let written = 0;
  let skipped = false;
  updateSessions((sessions) => {
    const rec = Object.values(sessions).find((r) => isRecord(r) && r.backend === BACKEND && r.sessionId === batch.sessionId);
    // A stopped session gets nothing (a catch-up still under way when it stopped); its keys aren't kept, so the
    // bot's next send (which makes it busy again) has them reported then.
    if (!rec || rec.state === "stopped") return;
    const seen = Array.isArray(rec.codex?.seen) ? [...rec.codex.seen] : [];
    for (const { key, event } of batch.candidates) {
      if (seen.includes(key)) continue;
      // An approval of a turn whose end is reported already (a replay held behind a catch-up) is over: neither it
      // nor its answer goes out, or the session would get a turn that never ends.
      if (key.startsWith("ask:") && seen.includes(`end:${key.split(":")[1]}`)) {
        seen.push(key, `done:${key}`);
        skipped = true;
        continue;
      }
      // The answer to an approval this feed never reported says nothing.
      if (key.startsWith("done:ask:") && !seen.includes(key.slice("done:".length))) continue;
      writeHookEvent({ backend: BACKEND, sessionId: batch.sessionId, ...event }, deps);
      seen.push(key);
      written++;
    }
    if (written || skipped) rec.codex = { ...(rec.codex ?? {}), seen: seen.slice(-SEEN_MAX) };
  }, deps);
  return written;
}

/** The registry's record of this backend's session `sessionId` (lockless read), or null. */
export function sessionRecordOf(registry, sessionId) {
  return Object.values(registry.sessions).find((r) => isRecord(r) && r.backend === BACKEND && r.sessionId === sessionId) ?? null;
}
