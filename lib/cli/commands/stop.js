import { fail } from "../output.js";
import { assertBotMaySendInto, assertBotMayUseThread, isOwnThread } from "../../state/thread-access.js";
import { getThread, markStoppedByBot } from "../../state/thread-store.js";
import { threadWorker } from "../helpers.js";
import { redactedError } from "../../redact.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `stop --bot <id> --thread <id> [--any-thread] [--despite-takeover]
     Ends a run that is going (T3: interrupted, then the provider sessions detached;
     if it still goes: runActive, nothing detached, a note to run interrupt). On the
     bot's own thread, the failed or stalled wake of the run it stopped says
     stopped-on-purpose.`;

/**
 * `stop --bot <id> --thread <id> [--any-thread] [--despite-takeover]`. The backend ends a run that is going (or says it couldn't:
 * `runActive`). On the bot's own thread the stop is noted in the thread store first (`botStoppedAt`), before the run's
 * end can reach the watcher, so the wake for the run it stopped says the thread was stopped on purpose rather than
 * suggest a retry; the mark is put back as it was when the stop fails or leaves the run going. Another bot's stop
 * (`--any-thread`) says nothing about what the thread's own bot wants, so it is not noted.
 */
export function validateArgs({ values }) {
  if (!values.bot || !values.thread) fail("stop requires --bot <id> and --thread <id>");
}

export async function run({ values, flags }) {
  const bot = values.bot;
  if (!bot || !values.thread) fail("stop requires --bot <id> and --thread <id>");
  const { worker, threadId } = await threadWorker(bot, values.thread);
  assertBotMayUseThread(bot, threadId, flags);
  const takeoverGuard = { force: Boolean(flags["despite-takeover"]), command: "stop" };
  assertBotMaySendInto(threadId, takeoverGuard);
  await worker.connect();
  // Again right before it acts: the user may have taken the thread over since the command started.
  assertBotMaySendInto(threadId, takeoverGuard);
  const warnings = [];
  let before = null;
  let marked = false;
  if (isOwnThread(bot, threadId)) {
    try {
      before = getThread(threadId)?.botStoppedAt ?? null;
      marked = markStoppedByBot(threadId);
    } catch (e) {
      // The stop goes ahead; only the note for later wakes is missing.
      warnings.push(`the stop could not be noted in the thread store: ${redactedError(e)}`);
    }
  }
  const restore = () => {
    if (!marked) return;
    try {
      markStoppedByBot(threadId, {}, before ?? false);
    } catch {
      // Left marked: at worst a later wake of this run says it was stopped on purpose.
    }
  };
  let result;
  try {
    result = await worker.control.stop(threadId);
  } catch (e) {
    // A failure after the run was ended (T3: a detach after the interrupt landed) keeps the mark: the run was stopped.
    if (!e?.stopInterrupted) restore();
    throw e;
  }
  if (result?.runActive) restore();
  return { ok: true, threadId, ...result, ...(warnings.length ? { warnings } : {}) };
}
