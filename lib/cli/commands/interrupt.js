import { fail } from "../output.js";
import { assertBotMaySendInto, assertBotMayUseThread } from "../../state/thread-access.js";
import { threadWorker } from "../helpers.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `interrupt --bot <id> --thread <id> [--any-thread] [--despite-takeover]`;

export function validateArgs({ values }) {
  if (!values.bot || !values.thread) fail("interrupt requires --bot <id> and --thread <id>");
}

/** `interrupt --bot <id> --thread <id> [--any-thread] [--despite-takeover]`. */
export async function run(parsed) {
  validateArgs(parsed);
  const { values, flags } = parsed;
  const bot = values.bot;
  const { worker, threadId } = await threadWorker(bot, values.thread);
  assertBotMayUseThread(bot, threadId, flags);
  const takeoverGuard = { force: Boolean(flags["despite-takeover"]), command: "interrupt" };
  assertBotMaySendInto(threadId, takeoverGuard);
  await worker.connect();
  // Again right before it acts: the user may have taken the thread over since the command started.
  assertBotMaySendInto(threadId, takeoverGuard);
  const result = await worker.control.interrupt(threadId);
  return { ok: true, threadId, ...result };
}
