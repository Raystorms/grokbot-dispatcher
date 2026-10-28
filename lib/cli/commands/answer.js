import { assertBotMayUseThread } from "../../backend/t3/thread-access.js";
import { parseAnswersJson } from "../../backend/t3/thread-manage.js";
import { recordAnsweredRequest } from "../../sent-log.js";
import { botAndThread } from "../helpers.js";

/** `answer --bot <name> --thread <id> (--answer <text> | --answers <json>) [--request <id>] [--any-thread]`. */
export async function run(parsed, cmd) {
  const { values } = parsed;
  const { bot, worker, threadId } = await botAndThread(cmd, parsed);
  assertBotMayUseThread(bot, threadId, parsed.flags);
  await worker.connect();
  const result = await worker.requests.answer({
    threadId,
    requestId: values.request,
    answer: values.answer,
    answers: parseAnswersJson(values.answers),
  });
  recordAnsweredRequest(bot, threadId, result.requestId, "answer");
  return { ok: true, threadId, ...result };
}
