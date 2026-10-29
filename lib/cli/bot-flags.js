import { parseBotId, setBotName } from "../state/bots.js";

/**
 * The flags every command reads the same way: `--bot` is the bot's agent ID (checked and lower-cased here, in
 * place, so each command gets the ID the bot's files are named after), and `--bot-name` keeps the bot's display
 * name (lib/state/bots.js). Throws `bot-id-invalid` / `bot-name-invalid` before the command does anything.
 * @returns {{ name: string, previous: string | null, changed: boolean } | null} what `--bot-name` did
 */
export function applyBotFlags(parsed, deps = {}) {
  const { values } = parsed;
  if (values.bot !== undefined) values.bot = parseBotId(values.bot);
  if (values["bot-name"] === undefined) return null;
  if (!values.bot) throw new Error("--bot-name needs --bot <id>: it sets that bot's display name");
  return setBotName(values.bot, values["bot-name"], deps);
}
