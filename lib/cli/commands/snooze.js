import { snoozeThread } from "../../sessions/thread-actions.js";
import { botAndThreadIds } from "../helpers.js";

export function validateArgs(parsed, cmd) {
  return botAndThreadIds(cmd, parsed);
}

/** `snooze` / `unsnooze --bot <id> --thread <id> [--any-thread]` (lib/sessions/thread-actions.js snoozeThread). */
export async function run(parsed, cmd) {
  const { bot, thread } = validateArgs(parsed, cmd);
  return { ok: true, ...(await snoozeThread({ bot, thread, action: cmd, anyThread: Boolean(parsed.flags["any-thread"]) })) };
}
