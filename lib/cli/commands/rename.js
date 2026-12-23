import { assertBotMayUseThread } from "../../state/thread-access.js";
import { renameThread } from "../../sessions/thread-actions.js";
import { botAndThread, botAndThreadIds } from "../helpers.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `rename --bot <id> --thread <id> --title <text> [--any-thread]`;

export function validateArgs(parsed, cmd) {
  return botAndThreadIds(cmd, parsed);
}

/** `rename --bot <id> --thread <id> --title <text> [--any-thread]`. */
export async function run(parsed, cmd) {
  const { bot, worker, threadId } = await botAndThread(cmd, parsed);
  assertBotMayUseThread(bot, threadId, parsed.flags);
  return { ok: true, threadId, ...(await renameThread({ bot, worker, threadId, title: parsed.values.title })) };
}
