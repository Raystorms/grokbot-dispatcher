import { snoozeThread } from "../../sessions/thread-actions.js";
import { botAndThreadIds } from "../helpers.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `snooze | unsnooze --bot <id> --thread <id> [--any-thread]   (T3 only)
     snooze: on hold until unsnoozed (T3's own snooze, no wake time), settled threads too.
     While snoozed the watcher sends no wake for it and arms no limit resume; threads
     and read show snoozed: true. unsnooze, or a send into it, takes it off; what
     happened meanwhile is not replayed. T3 refuses it while an approval waits or a
     run is queued, and settling a thread ends its snooze.`;

export function validateArgs(parsed, cmd) {
  return botAndThreadIds(cmd, parsed);
}

/** `snooze` / `unsnooze --bot <id> --thread <id> [--any-thread]` (lib/sessions/thread-actions.js snoozeThread). */
export async function run(parsed, cmd) {
  const { bot, thread } = validateArgs(parsed, cmd);
  return { ok: true, ...(await snoozeThread({ bot, thread, action: cmd, anyThread: Boolean(parsed.flags["any-thread"]) })) };
}
