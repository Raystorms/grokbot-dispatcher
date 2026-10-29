import { readThreadLog } from "../state/thread-log.js";
import { findSession } from "../state/session-registry.js";
import { HELD_STATES, takeoverState } from "../state/takeover-store.js";
import { botThreadLogPath } from "../paths.js";

export function assertBotMayUseThread(botName, threadId, flags) {
  if (flags["any-thread"]) return;
  const log = readThreadLog(botName);
  const owned = log.some((rec) => rec.threadId === threadId);
  if (!owned) {
    throw new Error(
      `Thread "${threadId}" is not in ${botThreadLogPath(botName)}. Pass --any-thread to override.`,
    );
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
