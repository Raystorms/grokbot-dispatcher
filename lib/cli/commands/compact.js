import { fail } from "../output.js";
import { assertBotMaySendInto, assertBotMayUseThread } from "../../state/thread-access.js";
import { recordSentMessage } from "../../state/sent-log.js";
import { threadWorker } from "../helpers.js";

export const COMPACT_NOTE = "The compaction's end doesn't wake you (wake policy act): use --wait, then send the next step in the same turn.";

export function validateArgs({ values }) {
  if (!values.bot || !values.thread) fail("compact requires --bot <id> and --thread <id>");
}

/** `compact --bot <id> --thread <id> [--any-thread] [--wait] [--timeout <sec>]`. */
export async function run(parsed) {
  validateArgs(parsed);
  const { values, flags } = parsed;
  const bot = values.bot;
  const { worker, threadId } = await threadWorker(bot, values.thread);
  assertBotMayUseThread(bot, threadId, flags);
  assertBotMaySendInto(threadId);
  await worker.connect();
  const out = await worker.control.compact(threadId, {
    wait: Boolean(flags.wait),
    timeoutRaw: values.timeout,
    beforeDispatch: (messageId) => recordSentMessage(bot, threadId, messageId),
  });
  // Under the default `act` wake policy a compaction's end wakes nobody (lib/watcher/core/notices.js).
  if (out?.ok && !flags.wait) return { ...out, note: COMPACT_NOTE };
  return out;
}
