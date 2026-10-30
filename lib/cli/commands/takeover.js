import { takeoverThread } from "../../sessions/thread-actions.js";
import { botAndThreadIds } from "../helpers.js";

/**
 * `takeover` / `handback --bot <id> --thread <id> [--any-thread]` (lib/sessions/thread-actions.js takeoverThread, which
 * the setup page's Take over and Hand back run too).
 */
export async function run(parsed, cmd) {
  const { bot, thread } = botAndThreadIds(cmd, parsed);
  return { ok: true, ...(await takeoverThread({ bot, thread, action: cmd, anyThread: Boolean(parsed.flags["any-thread"]) })) };
}
