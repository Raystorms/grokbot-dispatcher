import path from "node:path";
import { envValue } from "../env.js";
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

/**
 * A project's upstream (`settings.json`'s `projects["<repo folder>"].upstream`): the remote name, or the GitHub
 * `owner/name`, its new worktrees start from (its default branch, fetched first) and `--pr` fetches pull requests from
 * (lib/worktree/upstream.js). For a checkout whose `origin` is a fork that lags the repository it was forked from.
 */
const UPSTREAM_RE = /^(?:[A-Za-z0-9][\w.-]*|[\w.-]+\/[\w.-]+)$/;

/** The setting's key for a repository folder: resolved, slashes forward, no trailing one. */
const projectKey = (repoPath) => path.resolve(String(repoPath)).replace(/\\/g, "/").replace(/\/$/, "");

/** The upstream set for the repository at `repoPath` (null when none is). */
export function projectUpstream(repoPath, settings = readSettings()) {
  const projects = settings?.projects;
  if (!projects || typeof projects !== "object" || !repoPath) return null;
  const want = projectKey(repoPath);
  const caseless = process.platform === "win32";
  const same = (k) => (caseless ? k.toLowerCase() === want.toLowerCase() : k === want);
  const entry = Object.entries(projects).find(([k]) => same(projectKey(k)))?.[1];
  return typeof entry?.upstream === "string" && UPSTREAM_RE.test(entry.upstream) ? entry.upstream : null;
}

/**
 * Changes one entry of a map kept in `settings.json` (`data[field][key]`): `update` gets its current value and returns
 * the new one, or undefined to remove it. A map left empty is removed too.
 */
function updateMapEntry(data, field, key, update) {
  const map = data[field] && typeof data[field] === "object" && !Array.isArray(data[field]) ? data[field] : {};
  const next = update(map[key]);
  if (next === undefined) delete map[key];
  else map[key] = next;
  if (Object.keys(map).length) data[field] = map;
  else delete data[field];
}

/** Set (or with null clear) the upstream of the repository at `repoPath`; returns it. */
export function setProjectUpstream(repoPath, upstream, deps = {}) {
  if (upstream !== null && !UPSTREAM_RE.test(String(upstream))) throw new Error(`The upstream is a remote name or <owner>/<name>, not "${upstream}"`);
  const key = projectKey(repoPath);
  return updateJsonFile(
    deps.settingsFile ?? settingsPath(),
    (data) => {
      updateMapEntry(data, "projects", key, (current) => {
        const entry = { ...(current && typeof current === "object" ? current : {}) };
        if (upstream) entry.upstream = upstream;
        else delete entry.upstream;
        return Object.keys(entry).length ? entry : undefined;
      });
      return upstream ?? null;
    },
    deps,
  );
}

/**
 * A project's default provider instance (`settings.json`'s `defaultInstances["<T3 project id>"]`): what `launch` uses
 * when it is not given `--instance` (lib/cli/default-instance.js). A provider instance id is a word like `codex` or
 * `claudeAgent`; a project id is T3's own (never `__proto__`).
 */
export const INSTANCE_ID_RE = /^[\w.:-]+$/;
const PROJECT_ID_RE = /^(?!__proto__$)[\w.:-]+$/;

/** The own, usable entries of `settings.json`'s `defaultInstances`: `{ <project id>: <instance id> }`. */
export function projectDefaultInstances(settings = readSettings()) {
  const map = settings?.defaultInstances;
  if (!map || typeof map !== "object" || Array.isArray(map)) return {};
  return Object.fromEntries(Object.entries(map).filter(([id, v]) => PROJECT_ID_RE.test(id) && typeof v === "string" && INSTANCE_ID_RE.test(v)));
}

/** The default instance set for the T3 project `projectId` (null when none is). */
export function projectDefaultInstance(projectId, settings = readSettings()) {
  const map = projectDefaultInstances(settings);
  return typeof projectId === "string" && Object.hasOwn(map, projectId) ? map[projectId] : null;
}

/** Set (or with null clear) the default instance of the T3 project `projectId`; returns it. */
export function setProjectDefaultInstance(projectId, instance, deps = {}) {
  if (typeof projectId !== "string" || !PROJECT_ID_RE.test(projectId)) throw new Error(`Not a project id: "${projectId}"`);
  if (instance !== null && !INSTANCE_ID_RE.test(String(instance))) throw new Error(`The instance is a provider instance id such as codex, not "${instance}"`);
  return updateJsonFile(
    deps.settingsFile ?? settingsPath(),
    (data) => {
      updateMapEntry(data, "defaultInstances", projectId, () => instance || undefined);
      return instance ?? null;
    },
    deps,
  );
}

/** How often the watcher looks for a newer main to update this install to (the auto-update), by default. */
export const DEFAULT_AUTO_UPDATE_MINUTES = 5;
const AUTO_UPDATE_MIN_MINUTES = 1;
const AUTO_UPDATE_MAX_MINUTES = 24 * 60;

/**
 * The watcher's auto-update (lib/watcher/self-update.js createAutoUpdater): on unless `settings.json`'s `autoUpdate`
 * is false or `GROKBOT_DISPATCHER_AUTO_UPDATE` is `0`/`false`/`off`. `everyMs` is `autoUpdateMinutes` (1 … 1440,
 * DEFAULT_AUTO_UPDATE_MINUTES when not set or unusable).
 * @returns {{ enabled: boolean, everyMs: number }}
 */
export function autoUpdateSettings(settings = readSettings(), env = process.env) {
  const raw = envValue("AUTO_UPDATE", env);
  const off = (raw !== undefined && /^(0|false|off|no)$/i.test(String(raw).trim())) || settings?.autoUpdate === false;
  const n = Number(settings?.autoUpdateMinutes);
  const minutes = Number.isFinite(n) && n > 0 ? Math.min(AUTO_UPDATE_MAX_MINUTES, Math.max(AUTO_UPDATE_MIN_MINUTES, n)) : DEFAULT_AUTO_UPDATE_MINUTES;
  return { enabled: !off, everyMs: Math.round(minutes * 60_000) };
}

/**
 * Usage-paced `pick` overrides (`settings.json`'s `pick`: `{ floors?, tieWindowPercent?, difficulties?, tiers?, roles? }`),
 * merged with `config/pick.json` in lib/usage/pick-config.js. Returns `{}` when unset or not an object.
 */
export function pickSettings(settings = readSettings()) {
  const raw = settings?.pick;
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
}

/** The device's compute queue settings (`settings.json`'s `compute`; what each means: lib/compute/kinds.js queueConfig). `{}` when unset. */
export function computeSettings(settings = readSettings()) {
  const raw = settings?.compute;
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
}

/**
 * Dispatcher-wide default low-usage pause threshold (percent of usage LEFT) on the 5-hour (session) window, and on any
 * window that is neither 5-hour nor weekly, when neither `--pause-at` nor `notify pause-at --percent` is set.
 */
export const DEFAULT_PAUSE_AT = 10;
/** Dispatcher-wide default threshold on the weekly window, when neither `--pause-at-weekly` nor `notify pause-at --weekly` is set. */
export const DEFAULT_PAUSE_AT_WEEKLY = 2;

/**
 * One dispatcher-wide threshold from `settings.json`: a whole percent 1–99, or `null` / `false` / `"off"` to disable
 * by default; unset or invalid falls back to `fallback`. `from`: `settings` when the file set it, else `default`.
 * @returns {{ value: number | null, from: "settings" | "default" }}
 */
function settingPercent(raw, fallback) {
  if (raw === null || raw === false) return { value: null, from: "settings" };
  if (typeof raw === "string" && /^(off|none|0)$/i.test(raw.trim())) return { value: null, from: "settings" };
  if (Number.isInteger(raw) && raw >= 1 && raw <= 99) return { value: raw, from: "settings" };
  return { value: fallback, from: "default" };
}

/**
 * Dispatcher-wide default 5-hour pause threshold (`settings.json`'s `defaultPauseAt`): a whole percent 1–99, or
 * `null` / `false` / `"off"` to disable by default; unset or invalid falls back to DEFAULT_PAUSE_AT (10).
 * `withSource`: `{ value, from }` instead (`from`: `settings` or `default`).
 */
export function defaultPauseAt(settings = readSettings(), { withSource = false } = {}) {
  const r = settingPercent(settings?.defaultPauseAt, DEFAULT_PAUSE_AT);
  return withSource ? r : r.value;
}

/**
 * Dispatcher-wide default weekly pause threshold (`settings.json`'s `defaultPauseAtWeekly`), read like defaultPauseAt;
 * unset or invalid falls back to DEFAULT_PAUSE_AT_WEEKLY (2). `defaultPauseAt` never sets it.
 */
export function defaultPauseAtWeekly(settings = readSettings(), { withSource = false } = {}) {
  const r = settingPercent(settings?.defaultPauseAtWeekly, DEFAULT_PAUSE_AT_WEEKLY);
  return withSource ? r : r.value;
}
