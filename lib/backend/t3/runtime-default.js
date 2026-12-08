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
 * Null when T3 says nothing: its server answered, or (when it didn't) its settings file was read, with no mode in it.
 * The launch then runs in T3's built-in default, full access (launch.js T3_FALLBACK_RUNTIME_MODE). `{ unreadable: true }`
 * when T3 can't be taken to say nothing: its server didn't answer and its file is missing, corrupt or unreadable, or a
 * mode is set that this version doesn't know (a newer T3's, maybe narrower). A mode the user set may then be narrower,
 * so the launch never widens to full access on a guess (launch.js launchRuntimeMode).
 */

/** What t3DefaultRuntimeMode returns when T3's default can't be known (see above). */
export const UNREADABLE = Object.freeze({ unreadable: true });

/** A value set but not one of T3's modes this version knows. */
const unknownMode = (v) => v !== undefined && v !== null && !RUNTIME_MODES.has(v);

/** T3's `server.getConfig`: its live config, `settings` (as T3 resolves them) and `providers` among it. */
export const readServerConfig = (token, rpc = {}) => orchestrationRpc(token, "server.getConfig", {}, { timeoutMs: 15_000, ...rpc });

/**
 * The setting in a T3 settings object, for `projectId`: `{ runtimeMode, from: "t3-project" | "t3-settings" }`, null
 * when none is set, UNREADABLE when the one that applies is a mode this version doesn't know.
 */
export function runtimeModeFromSettings(settings, projectId) {
  if (!settings || typeof settings !== "object") return null;
  const own = projectId ? settings.projectSettingsOverrides?.[projectId]?.defaultRuntimeMode : undefined;
  if (RUNTIME_MODES.has(own)) return { runtimeMode: own, from: "t3-project" };
  if (unknownMode(own)) return UNREADABLE;
  const mode = settings.defaultRuntimeMode;
  if (unknownMode(mode)) return UNREADABLE;
  return RUNTIME_MODES.has(mode) ? { runtimeMode: mode, from: "t3-settings" } : null;
}

/**
 * The default runtime mode for a new thread in `projectId` (see above): `{ runtimeMode, from }`, null (T3 says nothing)
 * or UNREADABLE.
 * @param {string} token
 * @param {string | null} projectId
 * @param {{ getConfig?: () => Promise<object>, readSettingsFile?: () => object | null, log?: (e: string, f: object) => void }} [deps]
 *   `readSettingsFile`: the file's settings, null when there is none or it can't be read
 */
export async function t3DefaultRuntimeMode(token, projectId, deps = {}) {
  const getConfig = deps.getConfig ?? (() => readServerConfig(token, deps.rpc));
  let answered = false;
  try {
    const settings = (await getConfig())?.settings;
    answered = Boolean(settings && typeof settings === "object");
    const found = runtimeModeFromSettings(settings, projectId);
    if (found) return found;
  } catch {
    // Not answered (an older T3, a dropped socket): the settings file next.
  }
  if (answered) return null;
  // Unanswered: only a settings file that was read can say T3 has no default set. A missing one (T3's data may live
  // elsewhere) or a corrupt one says nothing to trust.
  const readFile = deps.readSettingsFile ?? (() => readJsonSafe(path.join(t3UserdataDir(), "settings.json")));
  let file = null;
  try {
    file = readFile();
  } catch {
    file = null;
  }
  if (file && typeof file === "object") return runtimeModeFromSettings(file, projectId);
  return UNREADABLE;
}
