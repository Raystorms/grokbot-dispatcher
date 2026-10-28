import { mkdirSync } from "node:fs";
import path from "node:path";
import { notifyConfigPath } from "../paths.js";
import { secureSecretFile } from "../secret-file.js";
import { readJsonForUpdate, readJsonSafe, withFileLock, writeJsonAtomic } from "../json-store.js";
import {
  DEFAULT_KEY_HEADER,
  normalizeKey,
  stripHeaderPrefix,
  validateHeaderName,
  validateKey,
  validateWebhookUrl,
} from "../notifiers/grokbot.js";
import { connectorType, getNotifier, unknownConnectorError } from "../notifiers/index.js";
import { normalizeWakeSettings } from "../wake/policy.js";

/**
 * Per-bot wake delivery config, stored outside the repo at ~/.grokbot-dispatcher/notify.json (user-only ACL). Shape:
 *   { "bots": { "<bot>": { "url": "https://…", "key": "<value>", "header": "Authorization" } },
 *     "userName": "…", "stallMinutes": 20, "jobHoldMinutes": 40, "monitorHoldMinutes": 10, "pauseAt": { "<bot>": 15 } }
 * A bot entry may name its connector with `"type"` (lib/notifiers/); left out it is `grokbot` (the
 * routine webhook above), so entries saved before connectors existed need no change.
 * `pauseAt`: each bot's default low-usage pause threshold (percent left), for threads launched
 * without `--pause-at` (lib/usage/pause/controller.js).
 * `wake`: each bot's wake policy, `{ "<bot>": { wakePolicy, settleSeconds, resend } }` (lib/wake/policy.js).
 * `key` is sent verbatim as the header value (it may already carry a scheme like "Bearer …"); a leading
 * "<header>: " (the whole pasted line) is stripped on save and on load.
 */
export { DEFAULT_KEY_HEADER, normalizeKey, stripHeaderPrefix, validateHeaderName, validateKey, validateWebhookUrl };

function configFile(deps = {}) {
  return deps.configFile ?? notifyConfigPath();
}

/**
 * Normalize one bot entry with its connector; returns null when the entry is unusable. An entry naming
 * an unknown connector is kept as `{ type, error }` (no other field, so no secret), so the watcher logs
 * why it can't deliver and `notify test` says so, instead of the bot silently counting as unconfigured.
 */
export function normalizeBotEntry(entry) {
  if (!entry || typeof entry !== "object") return null;
  const type = connectorType(entry);
  const notifier = getNotifier(type);
  if (!notifier) return { type, error: unknownConnectorError(entry) };
  try {
    return { type, ...notifier.normalizeConfig(entry) };
  } catch {
    return null;
  }
}

/** Normalize a parsed notify-config object; returns `{ bots: {} }` for anything unusable. */
export function normalizeNotifyConfig(data) {
  const bots = {};
  const raw = data && typeof data === "object" && data.bots && typeof data.bots === "object" ? data.bots : {};
  for (const [name, entry] of Object.entries(raw)) {
    const norm = normalizeBotEntry(entry);
    if (norm) bots[name] = norm;
  }
  const userName = typeof data?.userName === "string" && data.userName.trim() ? data.userName.trim() : undefined;
  // Stall window for held completions (see resolveStallMs); validated where it is used.
  const stallMinutes = typeof data?.stallMinutes === "number" || typeof data?.stallMinutes === "string" ? data.stallMinutes : undefined;
  // Cap on holding a wake for background jobs (see resolveJobHoldMs); validated where it is used.
  const jobHoldMinutes = typeof data?.jobHoldMinutes === "number" || typeof data?.jobHoldMinutes === "string" ? data.jobHoldMinutes : undefined;
  // Cap on holding a wake for watches alone (see resolveMonitorHoldMs); validated where it is used.
  const monitorHoldMinutes = typeof data?.monitorHoldMinutes === "number" || typeof data?.monitorHoldMinutes === "string" ? data.monitorHoldMinutes : undefined;
  // Per-bot default low-usage pause threshold: whole percents 1-99 only.
  const pauseAt = {};
  if (data?.pauseAt && typeof data.pauseAt === "object" && !Array.isArray(data.pauseAt)) {
    for (const [name, v] of Object.entries(data.pauseAt)) if (Number.isInteger(v) && v >= 1 && v <= 99) pauseAt[name] = v;
  }
  // Per-bot wake policy: only the usable fields of each entry (see normalizeWakeSettings).
  const wake = {};
  if (data?.wake && typeof data.wake === "object" && !Array.isArray(data.wake)) {
    for (const [name, v] of Object.entries(data.wake)) {
      const norm = normalizeWakeSettings(v);
      if (norm) wake[name] = norm;
    }
  }
  return {
    bots,
    ...(Object.keys(pauseAt).length ? { pauseAt } : {}),
    ...(Object.keys(wake).length ? { wake } : {}),
    ...(userName ? { userName } : {}),
    ...(stallMinutes !== undefined ? { stallMinutes } : {}),
    ...(jobHoldMinutes !== undefined ? { jobHoldMinutes } : {}),
    ...(monitorHoldMinutes !== undefined ? { monitorHoldMinutes } : {}),
  };
}

/** Parse the raw file text into { bots: { name: entry } }; invalid entries are dropped. */
export function parseNotifyConfig(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return { bots: {} };
  }
  return normalizeNotifyConfig(data);
}

export const DEFAULT_USER_NAME = "The user";

/** Name used in "<name> stepped in" (notify user --name). */
export function notifyUserName(config) {
  return config?.userName ?? DEFAULT_USER_NAME;
}

export function readNotifyConfig(deps = {}) {
  const file = configFile(deps);
  return normalizeNotifyConfig(readJsonSafe(file, () => null));
}

/** Bot names are file-derived and Windows paths are case-insensitive, so match case-insensitively. */
export function findBotConfig(config, botName) {
  const bots = config?.bots ?? {};
  if (bots[botName]) return bots[botName];
  const lower = String(botName).toLowerCase();
  for (const [name, entry] of Object.entries(bots)) {
    if (name.toLowerCase() === lower) return entry;
  }
  return null;
}

function writeConfigFile(data, deps = {}) {
  const file = configFile(deps);
  mkdirSync(path.dirname(file), { recursive: true });
  const secure = deps.secureSecretFile ?? secureSecretFile;
  writeJsonAtomic(file, data, { pretty: true, mode: 0o600, beforeRename: (tmp) => secure(tmp, deps) });
}

/** Locked read-modify-write: two `notify set` runs at once must not drop a bot's entry. */
function updateRawConfig(fn, deps = {}) {
  const file = configFile(deps);
  return withFileLock(file, () => {
    // Strict: a config that can't be parsed is reported, not replaced by one with only this change.
    const data = readJsonForUpdate(file, () => ({ bots: {} }));
    if (!data.bots || typeof data.bots !== "object") data.bots = {};
    const out = fn(data);
    if (out !== false) writeConfigFile(data, deps);
    return out;
  });
}

function existingName(bots, botName) {
  const lower = botName.toLowerCase();
  return Object.keys(bots).find((n) => n.toLowerCase() === lower) ?? botName;
}

export function setBotNotifyConfig(botName, { url, key, header }, deps = {}) {
  const validHeader = validateHeaderName(header);
  const entry = {
    url: validateWebhookUrl(url),
    key: normalizeKey(key, validHeader),
    header: validHeader,
  };
  updateRawConfig((data) => {
    data.bots[existingName(data.bots, botName)] = entry;
  }, deps);
  return describeBotConfig(botName, entry);
}

export function setNotifyUserName(name, deps = {}) {
  const clean = String(name ?? "").trim();
  if (!clean || clean.length > 60 || /[\r\n]/.test(clean)) throw new Error("notify user needs --name <1-60 characters>");
  updateRawConfig((data) => {
    data.userName = clean;
  }, deps);
  return clean;
}

/** A bot's default low-usage pause threshold (`notify pause-at`); null removes it. */
export function setBotPauseAt(botName, percent, deps = {}) {
  updateRawConfig((data) => {
    if (!data.pauseAt || typeof data.pauseAt !== "object" || Array.isArray(data.pauseAt)) data.pauseAt = {};
    const lower = String(botName).toLowerCase();
    for (const name of Object.keys(data.pauseAt)) if (name.toLowerCase() === lower) delete data.pauseAt[name];
    if (percent !== null) data.pauseAt[botName] = percent;
    if (!Object.keys(data.pauseAt).length) delete data.pauseAt;
  }, deps);
  return percent;
}

/**
 * Change a bot's wake policy (`notify wake`): `changes` fields are set (an `undefined` one is left as it is),
 * `reset` drops the bot's entry first. Returns the bot's entry as stored (null when it has none).
 */
export function setBotWakeSettings(botName, changes = {}, { reset = false } = {}, deps = {}) {
  let stored = null;
  updateRawConfig((data) => {
    if (!data.wake || typeof data.wake !== "object" || Array.isArray(data.wake)) data.wake = {};
    const lower = String(botName).toLowerCase();
    let prev = {};
    for (const name of Object.keys(data.wake)) {
      if (name.toLowerCase() !== lower) continue;
      prev = data.wake[name] ?? {};
      delete data.wake[name];
    }
    const next = { ...(reset ? {} : normalizeWakeSettings(prev) ?? {}) };
    for (const [field, value] of Object.entries(changes)) if (value !== undefined) next[field] = value;
    stored = normalizeWakeSettings(next);
    if (stored) data.wake[botName] = stored;
    if (!Object.keys(data.wake).length) delete data.wake;
  }, deps);
  return stored;
}

export function removeBotNotifyConfig(botName, deps = {}) {
  return updateRawConfig((data) => {
    const name = existingName(data.bots, botName);
    if (!data.bots[name]) return false;
    delete data.bots[name];
    return true;
  }, deps);
}

/** Safe description from the bot's connector (grokbot: host only, never the path, query, or key). */
export function describeBotConfig(botName, entry) {
  if (!entry) return { bot: botName, configured: false };
  const notifier = entry.error ? null : getNotifier(connectorType(entry));
  if (!notifier) return { bot: botName, configured: true, connector: connectorType(entry), error: entry.error ?? unknownConnectorError(entry) };
  return { bot: botName, configured: true, ...notifier.describe(entry) };
}
