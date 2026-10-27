import { DEFAULT_KEY_HEADER, findBotConfig, readNotifyConfig, setBotNotifyConfig } from "../notify-config.js";

/** A bot name typed on the page (no --bot): it names files in the data folder, so no separators or dots-only names. */
const BOT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

export function validateBotName(raw) {
  const name = String(raw ?? "").trim();
  if (!BOT_NAME_RE.test(name)) throw new Error("Bot name must be 1-64 letters, digits, '.', '_' or '-', starting with a letter or digit");
  return name;
}

/**
 * What the setup page can do. Each action takes plain values and returns a safe result (never the key);
 * `deps` reaches setBotNotifyConfig and readNotifyConfig (configFile, secureSecretFile, ...).
 * `sendTest` and `gatherStatus` come later.
 */
export function createSetupActions({ bot = null, header = null } = {}, deps = {}) {
  return {
    /**
     * Save the bot's webhook. The header is --header, else the one the bot already uses, else the default,
     * so a save from the page doesn't reset a header set with `notify set --header`.
     */
    save({ bot: typedBot, url, key } = {}) {
      // --bot is taken as given, as `notify set --bot` takes it; only a name typed on the page is checked.
      const name = bot ?? validateBotName(typedBot);
      const existing = findBotConfig(readNotifyConfig(deps), name);
      const useHeader = header ?? (existing && !existing.error ? existing.header : null) ?? DEFAULT_KEY_HEADER;
      const described = setBotNotifyConfig(name, { url, key, header: useHeader }, deps);
      return { bot: name, urlHost: described.urlHost ?? null, header: described.header, keySet: Boolean(described.keySet) };
    },
  };
}
