import { readJsonSafe, updateJsonFile } from "../json-store.js";
import { settingsPath } from "../paths.js";

/** `settings.json` in the data folder as an object; `{}` when it is missing, unreadable or not an object. */
export function readSettings(file = settingsPath()) {
  const value = readJsonSafe(file, () => ({}));
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

/**
 * The Claude Code backend's Remote Control opt-in (`settings.json`'s `claude.remoteControl`; off by
 * default): a launch that doesn't say `--remote-control` itself takes this as its default (lib/backend/claude/control.js).
 */
export function claudeRemoteControlEnabled(settings = readSettings()) {
  return Boolean(settings?.claude?.remoteControl);
}

/** Turn the Claude Code backend's Remote Control opt-in on or off; returns the new value. */
export function setClaudeRemoteControl(on, deps = {}) {
  const file = deps.settingsFile ?? settingsPath();
  return updateJsonFile(
    file,
    (data) => {
      if (on) {
        data.claude = { ...(data.claude && typeof data.claude === "object" ? data.claude : {}), remoteControl: true };
      } else if (data.claude && typeof data.claude === "object") {
        delete data.claude.remoteControl;
        if (Object.keys(data.claude).length === 0) delete data.claude;
      }
      return Boolean(on);
    },
    deps,
  );
}
