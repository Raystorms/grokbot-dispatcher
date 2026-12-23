import { getThread } from "./thread-store.js";
import { findSession } from "./session-registry.js";
import { HELD_STATES, takeoverState } from "./takeover-store.js";
import { codedError } from "../coded-error.js";
import { sameBot } from "../text.js";

/** The thread store says the thread is `botId`'s, started or claimed by it (what the bot's commands may act on without `--any-thread`). */
export function isOwnThread(botId, threadId, deps = {}) {
  const rec = getThread(threadId, deps);
  return Boolean(rec?.bot) && sameBot(rec.bot, botId);
}

export function assertBotMayUseThread(botId, threadId, flags) {
  if (flags["any-thread"]) return;
  if (!isOwnThread(botId, threadId)) {
    throw new Error(`Thread "${threadId}" is not one of this bot's threads (the thread store has the threads each bot started or claimed). Pass --any-thread to override, or claim it to get its wakes.`);
  }
}

/** The flag that posts into a taken-over T3 thread anyway (send, answer, approve, compact, interrupt, stop, next). */
export const DESPITE_TAKEOVER_FLAG = "despite-takeover";

/**
 * The bot sends nothing into a thread the user has until it is handed back: no prompt (steered or not), compaction,
 * answer, approval, interrupt or stop. Refused, code "session-taken-over":
 * - on every backend, a thread the user has taken over (`takeover`, state "taken-over");
 * - on a CLI session (lib/state/session-registry.js), also one the user stepped into (state "paused"). A T3 thread the
 *   watcher paused because the user typed in it is still sent into (its wakes stay held), as before.
 * `force` (`--despite-takeover`) posts anyway, into a T3 thread only: a CLI session the user has is never forced (a
 * send would stop the process they are attached to, and codex would load again a thread its app has). The takeover
 * file is read on every call, so a command calls this again right before it posts (a send's `beforeDispatch`): a run
 * that started before the user took the thread over is refused too. `command` names the command in the error.
 */
export function assertBotMaySendInto(threadId, { force = false, command = "send" } = {}) {
  const held = takeoverState(threadId);
  if (!HELD_STATES.has(held?.state)) return;
  const cliSession = Boolean(findSession(threadId));
  if (held.state !== "taken-over" && !cliSession) return;
  if (force && !cliSession) return;
  const how = held.state === "paused" ? "stepped in" : "taken it over";
  const by = typeof held.bot === "string" && held.bot ? `--bot ${held.bot} ` : "";
  throw codedError(
    `The user has ${how} (thread ${threadId}): ${command} sent nothing into it. When the user gives it back, run handback ${by}--thread ${threadId} first; ` +
      (cliSession ? "a session the user has is never forced." : `pass --${DESPITE_TAKEOVER_FLAG} only if the bot really must post into it anyway.`),
    "session-taken-over",
  );
}
