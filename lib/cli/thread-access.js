import { getThread } from "../state/thread-store.js";
import { findSession } from "../state/session-registry.js";
import { HELD_STATES, takeoverState } from "../state/takeover-store.js";

export function assertBotMayUseThread(botId, threadId, flags) {
  if (flags["any-thread"]) return;
  const rec = getThread(threadId);
  if (!rec || rec.bot.toLowerCase() !== String(botId ?? "").toLowerCase()) {
    throw new Error(`Thread "${threadId}" is not one of this bot's threads (the thread store has the threads each bot started). Pass --any-thread to override.`);
  }
}

/**
 * A CLI session (lib/state/session-registry.js) the user has, stepped in or taken over: the bot sends nothing into
 * it (no prompt, compaction, answer, interrupt or stop) until it is handed back. Throws code "session-taken-over".
 * A T3 thread is never a CLI session, so this never refuses one.
 */
export function assertBotMaySendInto(threadId) {
  const session = findSession(threadId);
  if (!session) return;
  const held = takeoverState(threadId);
  if (!HELD_STATES.has(held?.state)) return;
  const err = new Error(
    `The user has session ${threadId} (${held.state === "paused" ? "stepped in" : "taken over"}): the bot sends nothing into it until handback --thread ${threadId}.`,
  );
  err.code = "session-taken-over";
  throw err;
}
