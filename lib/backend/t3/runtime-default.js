import path from "node:path";
import { readJsonSafe } from "../../json-store.js";
import { t3UserdataDir } from "../../paths.js";
import { RUNTIME_MODES } from "./config.js";
import { orchestrationRpc } from "./ws-rpc.js";

/**
 * The runtime mode a T3 thread launched without `--runtime` gets: the default runtime mode in T3's own settings, as T3
 * gives a thread started in its app. T3 keeps it in its server settings (`defaultRuntimeMode`), with a per-project
 * override (`projectSettingsOverrides[<projectId>].defaultRuntimeMode`); the project's wins.
 *
 * Read from T3's server first (`server.getConfig`, its `settings` as T3 resolves them: its built-in default and an
 * administrator's policy included), then from its settings file (`settings.json` in T3's userdata), which T3 writes
 * sparsely: a value equal to T3's built-in default is left out of the file, so the file alone can say nothing.
 * Null when neither says (an older T3 without the setting, or neither could be read): the launch then runs in full
 * access (launch.js T3_FALLBACK_RUNTIME_MODE, T3's built-in default).
 */

const CONFIG_TAG = "server.getConfig";

/** The setting in a T3 settings object, for `projectId`: `{ runtimeMode, from: "t3-project" | "t3-settings" }`, else null. */
export function runtimeModeFromSettings(settings, projectId) {
  if (!settings || typeof settings !== "object") return null;
  const own = projectId ? settings.projectSettingsOverrides?.[projectId]?.defaultRuntimeMode : undefined;
  if (RUNTIME_MODES.has(own)) return { runtimeMode: own, from: "t3-project" };
  const mode = settings.defaultRuntimeMode;
  return RUNTIME_MODES.has(mode) ? { runtimeMode: mode, from: "t3-settings" } : null;
}

/**
 * The default runtime mode for a new thread in `projectId` (see above), or null.
 * @param {string} token
 * @param {string | null} projectId
 * @param {{ getConfig?: () => Promise<object>, readSettingsFile?: () => object | null, log?: (e: string, f: object) => void }} [deps]
 */
export async function t3DefaultRuntimeMode(token, projectId, deps = {}) {
  const getConfig = deps.getConfig ?? (() => orchestrationRpc(token, CONFIG_TAG, {}, { timeoutMs: 15_000, ...deps.rpc }));
  try {
    const found = runtimeModeFromSettings((await getConfig())?.settings, projectId);
    if (found) return found;
  } catch {
    // Not answered (an older T3, a dropped socket): the settings file next.
  }
  const readFile = deps.readSettingsFile ?? (() => readJsonSafe(path.join(t3UserdataDir(), "settings.json")));
  try {
    return runtimeModeFromSettings(readFile(), projectId);
  } catch {
    return null;
  }
}
