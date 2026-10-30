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

/** How `merge` merges a pull request: a merge commit (the default), a squash merge or a rebase (gh pr merge's three). */
export const MERGE_METHODS = Object.freeze(["merge", "squash", "rebase"]);
export const DEFAULT_MERGE_METHOD = "merge";

/** `settings.json`'s `mergeMethod` when it is one of MERGE_METHODS, else null (not set). */
export function configuredMergeMethod(settings = readSettings()) {
  return MERGE_METHODS.includes(settings?.mergeMethod) ? settings.mergeMethod : null;
}

/** Set `mergeMethod` (null: back to the default, the key removed); returns the method now in effect. */
export function setMergeMethod(method, deps = {}) {
  if (method !== null && !MERGE_METHODS.includes(method)) throw new Error(`The merge method is one of ${MERGE_METHODS.join(", ")}`);
  return updateJsonFile(
    deps.settingsFile ?? settingsPath(),
    (data) => {
      if (method) data.mergeMethod = method;
      else delete data.mergeMethod;
      return method ?? DEFAULT_MERGE_METHOD;
    },
    deps,
  );
}
