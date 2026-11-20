import { keepOpenThread } from "../../sessions/thread-actions.js";
import { botAndThreadIds } from "../helpers.js";

/**
 * `keep-open --bot <id> --thread <id> [--off]`: keep one of the bot's own threads open after its backend settles it
 * (T3 does when the thread's PR merges), or with `--off` stop doing so (lib/sessions/thread-actions.js keepOpenThread).
 * Only the bot's own threads: there is no `--any-thread`.
 */
export function validateArgs(parsed, cmd) {
  if (parsed.flags["any-thread"]) throw new Error("keep-open takes no --any-thread: only the bot that started a thread can keep it open");
  return botAndThreadIds(cmd, parsed);
}

export async function run(parsed, cmd) {
  const { bot, thread } = validateArgs(parsed, cmd);
  return { ok: true, ...(await keepOpenThread({ bot, thread, off: Boolean(parsed.flags.off) })) };
}
