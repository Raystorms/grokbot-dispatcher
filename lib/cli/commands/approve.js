import { assertBotMaySendInto, assertBotMayUseThread } from "../../state/thread-access.js";
import { recordAnsweredRequest } from "../../state/sent-log.js";
import { botAndThread } from "../helpers.js";

/** `approve --bot <id> --thread <id> --decision <decision> [--request <id>] [--any-thread]`. */
export async function run(parsed, cmd) {
  const { values } = parsed;
  const { bot, worker, threadId } = await botAndThread(cmd, parsed);
  assertBotMayUseThread(bot, threadId, parsed.flags);
  assertBotMaySendInto(threadId);
  await worker.connect();
  const result = await worker.requests.approve({
    threadId,
    requestId: values.request,
    decision: values.decision,
  });
  recordAnsweredRequest(bot, threadId, result.requestId, "approve");
  return { ok: true, threadId, ...result };
}
