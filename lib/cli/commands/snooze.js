import { snoozeThread } from "../../sessions/thread-actions.js";
import { botAndThreadIds } from "../helpers.js";

/** `snooze` / `unsnooze --bot <id> --thread <id> [--any-thread]` (lib/sessions/thread-actions.js snoozeThread). */
export async function run(parsed, cmd) {
  const { bot, thread } = botAndThreadIds(cmd, parsed);
  return { ok: true, ...(await snoozeThread({ bot, thread, action: cmd, anyThread: Boolean(parsed.flags["any-thread"]) })) };
}
