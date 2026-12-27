import { assertBotMaySendInto } from "../../state/thread-access.js";
import { parseAnswersJson } from "../flag-values.js";
import { recordAnsweredRequest } from "../../state/sent-log.js";
import { botAndThread, botAndThreadIds, guardedThread } from "../helpers.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `answer --bot <id> --thread <id> (--answer <text> | --answers <json>)
       [--request <id>] [--any-thread] [--despite-takeover]      (reply to a question)`;

export function validateArgs(parsed, cmd) {
  botAndThreadIds(cmd, parsed);
  parseAnswersJson(parsed.values.answers);
}

/** `answer --bot <id> --thread <id> (--answer <text> | --answers <json>) [--request <id>] [--any-thread] [--despite-takeover]`. */
export async function run(parsed, cmd) {
  const { values } = parsed;
  const { bot, worker, threadId } = await botAndThread(cmd, parsed);
  const takeoverGuard = await guardedThread({ bot, worker, threadId, flags: parsed.flags, command: "answer" });
  const result = await worker.requests.answer({
    threadId,
    // T3: again right before each answer goes out (approve --all answers several, one by one).
    beforeDispatch: () => assertBotMaySendInto(threadId, takeoverGuard),
    requestId: values.request,
    answer: values.answer,
    answers: parseAnswersJson(values.answers),
  });
  // Where the request is: on a delegated helper's thread when that asked it.
  recordAnsweredRequest(bot, result.helperThreadId ?? threadId, result.requestId, "answer");
  return { ok: true, threadId, ...result };
}
