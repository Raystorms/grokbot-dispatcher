import { readJsonSafe } from "../json-store.js";
import { settingsPath } from "../paths.js";

/** `settings.json` in the data folder as an object; `{}` when it is missing, unreadable or not an object. */
export function readSettings(file = settingsPath()) {
  const value = readJsonSafe(file, () => ({}));
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}
