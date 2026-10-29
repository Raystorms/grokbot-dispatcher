import { fail } from "../output.js";
import { assertBotMaySendInto, assertBotMayUseThread } from "../thread-access.js";
import { recordSentMessage } from "../../state/sent-log.js";
import { threadWorker } from "../helpers.js";

/** `compact --bot <name> --thread <id> [--any-thread] [--wait] [--timeout <sec>]`. */
export async function run({ values, flags }) {
  const bot = values.bot;
  if (!bot || !values.thread) fail("compact requires --bot <name> and --thread <id>");
  const { worker, threadId } = await threadWorker(bot, values.thread);
  assertBotMayUseThread(bot, threadId, flags);
  assertBotMaySendInto(threadId);
  await worker.connect();
  return worker.control.compact(threadId, {
    wait: Boolean(flags.wait),
    timeoutRaw: values.timeout,
    beforeDispatch: (messageId) => recordSentMessage(bot, threadId, messageId),
  });
}
