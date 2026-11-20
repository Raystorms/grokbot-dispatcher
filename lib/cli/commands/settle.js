import { organizeThread } from "../../sessions/thread-actions.js";
import { botAndThreadIds } from "../helpers.js";

/**
 * `settle` / `unsettle` / `archive` / `unarchive --bot <id> --thread <id> [--any-thread]` (lib/sessions/thread-actions.js
 * organizeThread, which the setup page's Settle and Reactivate run too).
 */
export function validateArgs(parsed, cmd) {
  return botAndThreadIds(cmd, parsed);
}

export async function run(parsed, cmd) {
  const { bot, thread } = validateArgs(parsed, cmd);
  return { ok: true, ...(await organizeThread({ bot, thread, action: cmd, anyThread: Boolean(parsed.flags["any-thread"]), byBot: true })) };
}
