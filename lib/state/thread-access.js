import { getThread } from "./thread-store.js";
import { findSession } from "./session-registry.js";
import { HELD_STATES, takeoverState } from "./takeover-store.js";

/** The thread store says `botId` started the thread (what the bot's commands may act on without `--any-thread`). */
export function isOwnThread(botId, threadId, deps = {}) {
  const rec = getThread(threadId, deps);
  return Boolean(rec?.bot) && rec.bot.toLowerCase() === String(botId ?? "").toLowerCase();
}

export function assertBotMayUseThread(botId, threadId, flags) {
  if (flags["any-thread"]) return;
  if (!isOwnThread(botId, threadId)) {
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
