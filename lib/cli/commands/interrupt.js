import { fail } from "../output.js";
import { assertBotMaySendInto, assertBotMayUseThread } from "../thread-access.js";
import { threadWorker } from "../helpers.js";

/** `interrupt --bot <name> --thread <id> [--any-thread]`. */
export async function run({ values, flags }) {
  const bot = values.bot;
  if (!bot || !values.thread) fail("interrupt requires --bot <name> and --thread <id>");
  const { worker, threadId } = await threadWorker(bot, values.thread);
  assertBotMayUseThread(bot, threadId, flags);
  assertBotMaySendInto(threadId);
  await worker.connect();
  const result = await worker.control.interrupt(threadId);
  return { ok: true, threadId, ...result };
}
