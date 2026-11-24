import { assertBotMaySendInto, assertBotMayUseThread } from "../../state/thread-access.js";
import { recordAnsweredRequest } from "../../state/sent-log.js";
import { botAndThread, botAndThreadIds } from "../helpers.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `approve --bot <id> --thread <id> --decision <accept|acceptForSession|
        acceptAlways|decline|cancel> [--request <id> | --all] [--any-thread] [--despite-takeover]
     --all: the same decision for every approval pending on the thread (an approval
     wake that lists several in its approvals).`;

export function validateArgs(parsed, cmd) {
  return botAndThreadIds(cmd, parsed);
}

/**
 * `approve --bot <id> --thread <id> --decision <decision> [--request <id> | --all] [--any-thread] [--despite-takeover]`. `--all`: the same
 * decision for every approval the thread has pending (a pooled approval wake's `approvals`), in one command.
 */
export async function run(parsed, cmd) {
  const { values } = parsed;
  const { bot, worker, threadId } = await botAndThread(cmd, parsed);
  assertBotMayUseThread(bot, threadId, parsed.flags);
  const takeoverGuard = { force: Boolean(parsed.flags["despite-takeover"]), command: "approve" };
  assertBotMaySendInto(threadId, takeoverGuard);
  await worker.connect();
  // Again right before it posts: the user may have taken the thread over since the command started.
  assertBotMaySendInto(threadId, takeoverGuard);
  const result = await worker.requests.approve({
    threadId,
    // T3: again right before each answer goes out (approve --all answers several, one by one).
    beforeDispatch: () => assertBotMaySendInto(threadId, takeoverGuard),
    requestId: values.request,
    decision: values.decision,
    ...(parsed.flags.all ? { all: true } : {}),
  });
  for (const id of Array.isArray(result.requestIds) ? result.requestIds : [result.requestId]) recordAnsweredRequest(bot, threadId, id, "approve");
  return { ok: true, threadId, ...result };
}
