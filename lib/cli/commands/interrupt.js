import { fail } from "../output.js";
import { assertBotMaySendInto, assertBotMayUseThread } from "../../state/thread-access.js";
import { threadWorker } from "../helpers.js";

export function validateArgs({ values }) {
  if (!values.bot || !values.thread) fail("interrupt requires --bot <id> and --thread <id>");
}

/** `interrupt --bot <id> --thread <id> [--any-thread]`. */
export async function run(parsed) {
  validateArgs(parsed);
  const { values, flags } = parsed;
  const bot = values.bot;
  const { worker, threadId } = await threadWorker(bot, values.thread);
  assertBotMayUseThread(bot, threadId, flags);
  assertBotMaySendInto(threadId);
  await worker.connect();
  const result = await worker.control.interrupt(threadId);
  return { ok: true, threadId, ...result };
}
