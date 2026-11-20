import { assertBotMaySendInto, assertBotMayUseThread } from "../../state/thread-access.js";
import { recordAnsweredRequest } from "../../state/sent-log.js";
import { botAndThread, botAndThreadIds } from "../helpers.js";

export function validateArgs(parsed, cmd) {
  return botAndThreadIds(cmd, parsed);
}

/**
 * `approve --bot <id> --thread <id> --decision <decision> [--request <id> | --all] [--any-thread]`. `--all`: the same
 * decision for every approval the thread has pending (a pooled approval wake's `approvals`), in one command.
 */
export async function run(parsed, cmd) {
  const { values } = parsed;
  const { bot, worker, threadId } = await botAndThread(cmd, parsed);
  assertBotMayUseThread(bot, threadId, parsed.flags);
  assertBotMaySendInto(threadId);
  await worker.connect();
  const result = await worker.requests.approve({
    threadId,
    requestId: values.request,
    decision: values.decision,
    ...(parsed.flags.all ? { all: true } : {}),
  });
  for (const id of Array.isArray(result.requestIds) ? result.requestIds : [result.requestId]) recordAnsweredRequest(bot, threadId, id, "approve");
  return { ok: true, threadId, ...result };
}
