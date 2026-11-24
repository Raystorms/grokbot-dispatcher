import { fail } from "../output.js";
import { assertBotMaySendInto, assertBotMayUseThread } from "../../state/thread-access.js";
import { recordSentMessage } from "../../state/sent-log.js";
import { threadWorker } from "../helpers.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `compact --bot <id> --thread <id> [--any-thread] [--wait] [--timeout <sec>] [--despite-takeover]`;

export const COMPACT_NOTE = "The compaction's end doesn't wake you (wake policy act): use --wait, then send the next step in the same turn.";

export function validateArgs({ values }) {
  if (!values.bot || !values.thread) fail("compact requires --bot <id> and --thread <id>");
}

/** `compact --bot <id> --thread <id> [--any-thread] [--wait] [--timeout <sec>] [--despite-takeover]`. */
export async function run(parsed) {
  validateArgs(parsed);
  const { values, flags } = parsed;
  const bot = values.bot;
  const { worker, threadId } = await threadWorker(bot, values.thread);
  assertBotMayUseThread(bot, threadId, flags);
  const takeoverGuard = { force: Boolean(flags["despite-takeover"]), command: "compact" };
  assertBotMaySendInto(threadId, takeoverGuard);
  await worker.connect();
  // Again once connected (a backend whose compaction has no beforeDispatch, codex, checks nothing later).
  assertBotMaySendInto(threadId, takeoverGuard);
  const out = await worker.control.compact(threadId, {
    wait: Boolean(flags.wait),
    timeoutRaw: values.timeout,
    beforeDispatch: (messageId) => {
      // Again right before it goes out: the user may have taken the thread over since the command started.
      assertBotMaySendInto(threadId, takeoverGuard);
      recordSentMessage(bot, threadId, messageId);
    },
  });
  // Under the default `act` wake policy a compaction's end wakes nobody (lib/watcher/core/notices.js).
  if (out?.ok && !flags.wait) return { ...out, note: COMPACT_NOTE };
  return out;
}
