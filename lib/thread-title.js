/** Thread titles the bots give their threads. */
import { codedError } from "./coded-error.js";

export const BOT_TITLE_SEPARATOR = " · ";

/**
 * Title with the bot's display name in front ("CoreBot · Fix noisy auth token"), so the sidebar shows who
 * started a thread. A title that already starts with that name is left as is. The name is the one kept in
 * bots.json (lib/state/bots.js), never the bot's ID.
 */
export function botTitle(displayName, title) {
  const t = String(title ?? "").trim();
  if (!displayName) return t;
  const prefix = `${displayName}${BOT_TITLE_SEPARATOR}`;
  if (t.toLowerCase().startsWith(prefix.toLowerCase())) return t;
  // Also accept other spacing around the dot ("CoreBot·x").
  if (new RegExp(`^${displayName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*·`, "i").test(t)) return t;
  return `${prefix}${t}`;
}

/**
 * The display name a new thread's title starts with (launch, fork). A bot with none yet can't start one:
 * throws `bot-name-missing`, so a thread is never titled with a bare ID.
 */
export function titleNameFor(botId, displayName) {
  if (displayName) return displayName;
  throw codedError(`No display name is kept for bot ${botId} yet: pass --bot-name <name> (once; it is kept, and a later --bot-name renames the bot)`, "bot-name-missing");
}
