/** Thread titles the bots give their threads. */

export const BOT_TITLE_SEPARATOR = " · ";

/**
 * Title with the bot's name in front ("CoreBot · Fix noisy auth token"), so the sidebar shows who
 * started a thread. A title that already starts with the bot's name is left as is.
 */
export function botTitle(botName, title) {
  const t = String(title ?? "").trim();
  if (!botName) return t;
  const prefix = `${botName}${BOT_TITLE_SEPARATOR}`;
  if (t.toLowerCase().startsWith(prefix.toLowerCase())) return t;
  // Also accept other spacing around the dot ("CoreBot·x").
  if (new RegExp(`^${botName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*·`, "i").test(t)) return t;
  return `${prefix}${t}`;
}
