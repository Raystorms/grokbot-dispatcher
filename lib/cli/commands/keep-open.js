import { keepOpenThread } from "../../sessions/thread-actions.js";
import { botAndThreadIds } from "../helpers.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `keep-open --bot <id> --thread <id> [--off]
     Keeps your own thread open: when T3 settles it because its PR merged, the watcher
     sends its final wake as usual, then unsettles it, so it keeps auto-compacting and
     waking you. --off takes the mark off; settle (and next, read --settle) does too, and
     the thread stays settled. merge and merge-when-green leave a marked thread
     unsettled (keptOpen). Not undone: a settle of a snoozed, archived or taken-over
     thread. Marking a settled thread doesn't reopen it (unsettle does). threads and
     read show keepOpen: true.`;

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
