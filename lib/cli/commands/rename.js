import { assertBotMayUseThread } from "../thread-access.js";
import { readThreadLog } from "../../state/thread-log.js";
import { botTitle } from "../../thread-title.js";
import { botAndThread } from "../helpers.js";
import { botDisplayName } from "../../state/bots.js";

/** `rename --bot <id> --thread <id> --title <text> [--any-thread]`. */
export async function run(parsed, cmd) {
  const { values } = parsed;
  const { bot, worker, threadId } = await botAndThread(cmd, parsed);
  assertBotMayUseThread(bot, threadId, parsed.flags);
  // The bot's own threads keep the "<display name> · " prefix; a thread renamed with --any-thread does not get it.
  const own = readThreadLog(bot).some((r) => r.threadId === threadId);
  // No connect() first: rename refuses an empty title before the session is read.
  const renamed = await worker.organize.rename(threadId, own && values.title?.trim() ? botTitle(botDisplayName(bot), values.title) : values.title);
  return { ok: true, threadId, ...renamed };
}
