import { assertBotMayUseThread } from "../../state/thread-access.js";
import { getThread, patchThread } from "../../state/thread-store.js";
import { botTitle } from "../../thread-title.js";
import { botAndThread, botAndThreadIds } from "../helpers.js";
import { botDisplayName } from "../../state/bots.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `rename --bot <id> --thread <id> --title <text> [--any-thread]`;

export function validateArgs(parsed, cmd) {
  return botAndThreadIds(cmd, parsed);
}

/** `rename --bot <id> --thread <id> --title <text> [--any-thread]`. */
export async function run(parsed, cmd) {
  const { values } = parsed;
  const { bot, worker, threadId } = await botAndThread(cmd, parsed);
  assertBotMayUseThread(bot, threadId, parsed.flags);
  // The bot's own threads keep the "<display name> · " prefix; a thread renamed with --any-thread does not get it.
  const own = getThread(threadId)?.bot.toLowerCase() === bot.toLowerCase();
  // No connect() first: rename refuses an empty title before the session is read.
  const renamed = await worker.organize.rename(threadId, own && values.title?.trim() ? botTitle(botDisplayName(bot), values.title) : values.title);
  // The store keeps the title the thread has now (what search and the lists show).
  if (typeof renamed?.title === "string") patchThread(threadId, { title: renamed.title });
  return { ok: true, threadId, ...renamed };
}
