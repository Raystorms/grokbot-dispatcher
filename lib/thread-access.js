import { readThreadLog } from "./thread-log.js";

export function assertBotMayUseThread(botName, threadId, flags) {
  if (flags["any-thread"]) return;
  const log = readThreadLog(botName);
  const owned = log.some((rec) => rec.threadId === threadId);
  if (!owned) {
    throw new Error(
      `Thread "${threadId}" is not in ~/.grokbot-dispatcher/${botName}.threads.json. Pass --any-thread to override.`,
    );
  }
}
