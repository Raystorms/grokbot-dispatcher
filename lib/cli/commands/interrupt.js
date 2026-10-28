import { fail } from "../../output.js";
import { assertBotMayUseThread } from "../../backend/t3/thread-access.js";
import { workerFor } from "../helpers.js";

/** `interrupt --bot <name> --thread <id> [--any-thread]`. */
export async function run({ values, flags }) {
  const bot = values.bot;
  if (!bot || !values.thread) fail("interrupt requires --bot <name> and --thread <id>");
  const worker = workerFor(bot);
  const threadId = await worker.threads.resolveId(values.thread);
  assertBotMayUseThread(bot, threadId, flags);
  await worker.connect();
  const result = await worker.control.interrupt(threadId);
  return { ok: true, threadId, ...result };
}
