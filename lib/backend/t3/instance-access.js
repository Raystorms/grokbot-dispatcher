import { getShellSnapshot, resolveProject } from "./client.js";
import { readServerConfig } from "./runtime-default.js";
import { findShellThread } from "./thread-id.js";

/**
 * The provider instances T3 won't start a thread on, read before a pick so it never chooses one T3 then refuses with
 * `Provider instance "<id>" is disabled for project <id>`. T3 decides it from its server settings, as `server.getConfig`
 * gives them (T3's resolveProjectProviderInstanceEnabled): the project's own switch
 * (`projectSettingsOverrides[<project>].providerInstances[<id>].enabled`) wins; else the instance's machine-wide one,
 * which `providers[].enabled` carries as T3 resolves it (its driver's default included); and an instance T3's settings
 * don't have at all (a provider cache a removed instance left behind) is refused, except T3's two built-in ones.
 */

/** T3's instances that are on without an entry in its settings. */
const BUILT_IN_INSTANCES = new Set(["codex", "claudeAgent"]);

export const DISABLED_IN_T3 = "disabled in T3";
export const DISABLED_FOR_PROJECT = "disabled in T3 for this project";
export const NOT_IN_T3 = "not set up in T3";

/** Why T3 won't start a thread on `instanceId` in `projectId` (null: no project), or null when it will (or can't tell). */
export function disabledReason(config, projectId, instanceId) {
  const settings = config?.settings;
  const own = projectId ? settings?.projectSettingsOverrides?.[projectId]?.providerInstances?.[instanceId]?.enabled : undefined;
  if (own === false) return DISABLED_FOR_PROJECT;
  if (own === true) return null;
  const instances = settings?.providerInstances;
  if (!instances || typeof instances !== "object") return null;
  const configured = Object.hasOwn(instances, instanceId) ? instances[instanceId] : undefined;
  const provider = (Array.isArray(config.providers) ? config.providers : []).find((p) => p?.instanceId === instanceId);
  // Not in T3's settings: off, as a driver T3 lists but nobody turned on, or gone altogether.
  if (!configured && !BUILT_IN_INSTANCES.has(instanceId)) return provider ? DISABLED_IN_T3 : NOT_IN_T3;
  const enabled = provider ? provider.enabled !== false : configured?.enabled !== false;
  return enabled ? null : DISABLED_IN_T3;
}

/**
 * The id of the project `project` names (id, title or folder), else of the T3 thread `threadId`'s project, else null:
 * also when the shell can't be read or doesn't have it, so what is off everywhere still counts. T3's shell is read only
 * when a project of T3's settings switches an instance and `project` isn't already its id.
 */
async function targetProjectId(config, { project, threadId }, getShell) {
  const switched = Object.keys(config?.settings?.projectSettingsOverrides ?? {}).filter((id) => config.settings.projectSettingsOverrides[id]?.providerInstances);
  if (!switched.length || (!project && !threadId)) return null;
  if (project && switched.includes(project)) return project;
  try {
    const shell = await getShell();
    return project ? resolveProject(shell, project).id : (findShellThread(shell, threadId)?.projectId ?? null);
  } catch {
    return null;
  }
}

/**
 * `instances.disabled`: of `instances`, those T3 won't start a thread on in the project `project` names, else in the
 * project of the T3 thread `threadId`, else anywhere, as `{ <id>: reason }`. Reads T3's live settings
 * (`server.getConfig`) and, when a project's switch may apply, its shell, both within `timeoutMs` (under the pick's own
 * limit, INSTANCE_ACCESS_TIMEOUT_MS); throws what the settings read throws.
 * @param {{ getConfig?: () => Promise<object>, getShell?: () => Promise<object>, timeoutMs?: number }} [deps] tests
 */
export async function readDisabledInstances(token, { project, threadId, instances = [] } = {}, deps = {}) {
  const deadline = Date.now() + (deps.timeoutMs ?? 8_000);
  const left = () => Math.max(1, deadline - Date.now());
  const getConfig = deps.getConfig ?? (() => readServerConfig(token, { timeoutMs: left() }));
  const getShell = deps.getShell ?? (() => getShellSnapshot(token, { fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(left()) }) }));
  const config = await getConfig();
  const projectId = await targetProjectId(config, { project, threadId }, getShell);
  const disabled = {};
  for (const id of new Set(instances)) {
    const why = typeof id === "string" && id ? disabledReason(config, projectId, id) : null;
    if (why) disabled[id] = why;
  }
  return disabled;
}
