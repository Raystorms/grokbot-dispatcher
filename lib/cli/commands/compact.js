import { fail } from "../../output.js";
import { assertBotMayUseThread } from "../../backend/t3/thread-access.js";
import { recordSentMessage } from "../../sent-log.js";
import { workerFor } from "../helpers.js";

/** `compact --bot <name> --thread <id> [--any-thread] [--wait] [--timeout <sec>]`. */
export async function run({ values, flags }) {
  const bot = values.bot;
  if (!bot || !values.thread) fail("compact requires --bot <name> and --thread <id>");
  const worker = workerFor(bot);
  const threadId = await worker.threads.resolveId(values.thread);
  assertBotMayUseThread(bot, threadId, flags);
  await worker.connect();
  return worker.control.compact(threadId, {
    wait: Boolean(flags.wait),
    timeoutRaw: values.timeout,
    beforeDispatch: (messageId) => recordSentMessage(bot, threadId, messageId),
  });
}
