import { claimThread } from "../../sessions/claim.js";
import { botAndThread, botAndThreadIds } from "../helpers.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `claim --bot <id> --thread <id> [--title <text>] [--force | --any-thread]   (T3 only)
     Makes a thread the bot didn't start its own (one the user started in T3): it is tracked,
     and its turns, questions and approvals wake this bot from now on. Nothing is sent into
     it. Another bot's thread is refused (thread-owned) unless --force or --any-thread: it
     then moves here, and only this bot is woken. A user takeover of it ends. --title
     renames it as rename does. One already the bot's is left as it is.`;

export function validateArgs(parsed, cmd) {
  return botAndThreadIds(cmd, parsed);
}

/** The flags that let a bot claim another bot's thread. */
export const mayTakeOver = (flags) => Boolean(flags.force || flags["any-thread"]);

/** `claim --bot <id> --thread <id> [--title <text>] [--force | --any-thread]` (lib/sessions/claim.js). */
export async function run(parsed, cmd) {
  const { bot, worker, threadId } = await botAndThread(cmd, parsed);
  return { ok: true, ...(await claimThread({ bot, worker, threadId, force: mayTakeOver(parsed.flags), title: parsed.values.title })) };
}
