import { parseBotId, setBotName, validateBotName } from "../state/bots.js";

/**
 * The flags every command reads the same way, checked: `--bot` is the bot's agent ID (checked and lower-cased here,
 * in place, so each command gets the ID the bot's files are named after), and `--bot-name` is a display name for
 * that bot. Throws `bot-id-invalid` / `bot-name-invalid`; reads and writes nothing.
 */
export function checkBotFlags(parsed) {
  const { values } = parsed;
  if (values.bot !== undefined) values.bot = parseBotId(values.bot);
  if (values["bot-name"] === undefined) return;
  if (!values.bot) throw new Error("--bot-name needs --bot <id>: it sets that bot's display name");
  validateBotName(values["bot-name"]);
}

/**
 * checkBotFlags, then `--bot-name` keeps the bot's display name (lib/state/bots.js), before the command does
 * anything.
 * @returns {{ name: string, previous: string | null, changed: boolean } | null} what `--bot-name` did
 */
export function applyBotFlags(parsed, deps = {}) {
  checkBotFlags(parsed);
  const { values } = parsed;
  if (values["bot-name"] === undefined) return null;
  return setBotName(values.bot, values["bot-name"], deps);
}
