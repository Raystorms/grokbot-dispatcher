import { fail } from "../output.js";
import { assertBotMaySendInto, assertBotMayUseThread } from "../../state/thread-access.js";
import { threadWorker } from "../helpers.js";

/** `stop --bot <id> --thread <id> [--any-thread]`. */
export async function run({ values, flags }) {
  const bot = values.bot;
  if (!bot || !values.thread) fail("stop requires --bot <id> and --thread <id>");
  const { worker, threadId } = await threadWorker(bot, values.thread);
  assertBotMayUseThread(bot, threadId, flags);
  assertBotMaySendInto(threadId);
  await worker.connect();
  const result = await worker.control.stop(threadId);
  return { ok: true, threadId, ...result };
}
