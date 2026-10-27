import { readFileSync } from "node:fs";
import { settingsPath } from "./paths.js";

/** `settings.json` in the data folder as an object; `{}` when it is missing, unreadable or not an object. */
export function readSettings(file = settingsPath()) {
  try {
    const value = JSON.parse(readFileSync(file, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}
