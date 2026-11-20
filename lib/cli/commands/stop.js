import { fail } from "../output.js";
import { assertBotMaySendInto, assertBotMayUseThread } from "../../state/thread-access.js";
import { markStoppedByBot } from "../../state/thread-store.js";
import { threadWorker } from "../helpers.js";
import { redactedError } from "../../redact.js";

/**
 * `stop --bot <id> --thread <id> [--any-thread]`. The backend ends a run that is going (or says it couldn't:
 * `runActive`); the thread store notes the stop, so a later failed or stalled wake for a run started before it says the
 * thread was stopped on purpose rather than suggest a retry.
 */
export async function run({ values, flags }) {
  const bot = values.bot;
  if (!bot || !values.thread) fail("stop requires --bot <id> and --thread <id>");
  const { worker, threadId } = await threadWorker(bot, values.thread);
  assertBotMayUseThread(bot, threadId, flags);
  assertBotMaySendInto(threadId);
  await worker.connect();
  const result = await worker.control.stop(threadId);
  try {
    markStoppedByBot(threadId);
  } catch (e) {
    // The stop itself went through; only the note for later wakes is missing.
    return { ok: true, threadId, ...result, warnings: [`the stop could not be noted in the thread store: ${redactedError(e)}`] };
  }
  return { ok: true, threadId, ...result };
}
