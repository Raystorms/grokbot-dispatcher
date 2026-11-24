import { takeoverThread } from "../../sessions/thread-actions.js";
import { botAndThreadIds } from "../helpers.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `takeover --bot <id> --thread <id> [--any-thread]
     The user has the thread (run it when they say so): every wake of it is held, those
     already planned or pooled too. Until handback, send, compact, interrupt, stop, answer,
     approve and next refuse it (session-taken-over), checked right before they post;
     --despite-takeover on any of them posts anyway (T3 only: a CLI session is never
     forced). To end the run as the user takes it, stop it before the takeover. The user
     typing in it pauses it the same way, silently (read shows takeover with what they typed).
handback --bot <id> --thread <id> [--any-thread]
     The bot has it again: notifications resume from the current state, nothing replayed.`;

/**
 * `takeover` / `handback --bot <id> --thread <id> [--any-thread]` (lib/sessions/thread-actions.js takeoverThread, which
 * the setup page's Take over and Hand back run too).
 */
export function validateArgs(parsed, cmd) {
  return botAndThreadIds(cmd, parsed);
}

export async function run(parsed, cmd) {
  const { bot, thread } = validateArgs(parsed, cmd);
  return { ok: true, ...(await takeoverThread({ bot, thread, action: cmd, anyThread: Boolean(parsed.flags["any-thread"]) })) };
}
