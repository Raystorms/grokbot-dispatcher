import { readThreadLog } from "../state/thread-log.js";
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
