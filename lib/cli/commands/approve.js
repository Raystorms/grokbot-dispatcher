import { assertBotMaySendInto } from "../../state/thread-access.js";
import { recordAnsweredRequest } from "../../state/sent-log.js";
import { botAndThread, botAndThreadIds, guardedThread } from "../helpers.js";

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
  const takeoverGuard = await guardedThread({ bot, worker, threadId, flags: parsed.flags, command: "approve" });
  const result = await worker.requests.approve({
    threadId,
    // T3: again right before each answer goes out (approve --all answers several, one by one).
    beforeDispatch: () => assertBotMaySendInto(threadId, takeoverGuard),
    requestId: values.request,
    decision: values.decision,
    ...(parsed.flags.all ? { all: true } : {}),
  });
  // Where the request is: on a delegated helper's thread when that asked it.
  const askedOn = result.helperThreadId ?? threadId;
  for (const id of Array.isArray(result.requestIds) ? result.requestIds : [result.requestId]) recordAnsweredRequest(bot, askedOn, id, "approve");
  return { ok: true, threadId, ...result };
}
