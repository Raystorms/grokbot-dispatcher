import { mkdirSync } from "node:fs";
import path from "node:path";
import { notifyConfigPath } from "../paths.js";
import { secureSecretFile } from "../secret-file.js";
import { readJsonCached, readJsonForUpdate, readJsonSafe, withFileLock, writeJsonAtomic } from "../json-store.js";
import {
  DEFAULT_KEY_HEADER,
  stripHeaderPrefix,
  validateHeaderName,
} from "../notifiers/grokbot.js";
import { validateWebhookUrl } from "../notifiers/http.js";
import { connectorType, DEFAULT_CONNECTOR, getNotifier, setupConnector, unknownConnectorError } from "../notifiers/index.js";
import { normalizeWakeSettings } from "../wake/policy.js";

/**
 * Per-bot wake delivery config, stored outside the repo at ~/.grokbot-dispatcher/notify.json (user-only ACL). Shape:
 *   { "bots": { "<bot id>": { "url": "https://…", "key": "<value>", "header": "Authorization" } },
 *     "userName": "…", "stallMinutes": 20, "jobHoldMinutes": 40, "monitorHoldMinutes": 10, "groupHoldMinutes": 60, "pauseAt": { "<bot id>": 15 },
 *     "pauseAtWeekly": { "<bot id>": 3 } }
 * Every per-bot map is keyed by the bot's agent ID (lib/state/bots.js); `bot migrate` moves one kept under a name.
 * A bot entry may name its connector with `"type"` (lib/notifiers/); left out it is `grokbot` (the
 * routine webhook above), so entries saved before connectors existed need no change. An `openbot` entry is
 * `{ "type": "openbot", "url": "https://…", "secret": "whsec_…" }` (lib/notifiers/openbot.js).
 * A `grokbot` entry that signs its requests instead of sending a key (`notify set --sign stripe`) is
 * `{ "url": "https://…", "secret": "…", "header": "X-Dispatcher-Signature", "sign": "stripe" }` (lib/notifiers/grokbot.js).
 * `pauseAt`: each bot's default low-usage pause threshold (percent left) on the 5-hour window, for threads launched
 * without `--pause-at`; `pauseAtWeekly`: the same on the weekly window, for threads launched without
 * `--pause-at-weekly` (lib/usage/pause/policy.js resolvePauseThresholds).
 * `contextGuard`: `{ "maxTokens": 200000, "cacheMinutes": { "<provider>": 60 } }`, when `send` refuses a thread whose
 * prompt cache has gone cold and whose context is large (lib/context-guard.js; `<provider>` is `claude`, `codex`, ...).
 * `wake`: each bot's wake policy, `{ "<bot id>": { wakePolicy, settleSeconds, poolSeconds, approvalPoolSeconds, capWakes, capWindowSeconds, resend } }` (lib/wake/policy.js).
 * `key` is sent verbatim as the header value (it may already carry a scheme like "Bearer …"); a leading
 * "<header>: " (the whole pasted line) is stripped on save and on load.
 */
export { DEFAULT_KEY_HEADER, stripHeaderPrefix, validateHeaderName, validateWebhookUrl };

function configFile(deps = {}) {
  return deps.configFile ?? notifyConfigPath();
}

/**
 * Normalize one bot entry with its connector; returns null when the entry is unusable. An entry naming
 * an unknown connector is kept as `{ type, error }` (no other field, so no secret), so the watcher logs
 * why it can't deliver and `notify test` says so, instead of the bot silently counting as unconfigured.
 */
function normalizeBotEntry(entry) {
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
  // Cap on holding a wake group member's completed wake (see resolveGroupHoldMs); validated where it is used.
  const groupHoldMinutes = typeof data?.groupHoldMinutes === "number" || typeof data?.groupHoldMinutes === "string" ? data.groupHoldMinutes : undefined;
  // Per-bot default low-usage pause thresholds (5-hour and weekly): whole percents 1-99, or null (explicitly off,
  // overriding the dispatcher default).
  const pauseAt = percentMap(data?.pauseAt);
  const pauseAtWeekly = percentMap(data?.pauseAtWeekly);
  // Per-bot wake policy: only the usable fields of each entry (see normalizeWakeSettings).
  const wake = {};
  if (data?.wake && typeof data.wake === "object" && !Array.isArray(data.wake)) {
    for (const [name, v] of Object.entries(data.wake)) {
      const norm = normalizeWakeSettings(v);
      if (norm) wake[name] = norm;
    }
  }
  const contextGuard = contextGuardOf(data?.contextGuard);
  return {
    bots,
    ...(contextGuard ? { contextGuard } : {}),
    ...(Object.keys(pauseAt).length ? { pauseAt } : {}),
    ...(Object.keys(pauseAtWeekly).length ? { pauseAtWeekly } : {}),
    ...(Object.keys(wake).length ? { wake } : {}),
    ...(userName ? { userName } : {}),
    ...(stallMinutes !== undefined ? { stallMinutes } : {}),
    ...(jobHoldMinutes !== undefined ? { jobHoldMinutes } : {}),
    ...(monitorHoldMinutes !== undefined ? { monitorHoldMinutes } : {}),
    ...(groupHoldMinutes !== undefined ? { groupHoldMinutes } : {}),
  };
}

/** `contextGuard`'s usable fields (positive numbers), or null; lib/context-guard.js fills in the defaults. */
function contextGuardOf(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const pos = (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);
  const out = {};
  if (pos(raw.maxTokens) !== null && Math.floor(raw.maxTokens) >= 1) out.maxTokens = Math.floor(raw.maxTokens);
  if (raw.cacheMinutes && typeof raw.cacheMinutes === "object" && !Array.isArray(raw.cacheMinutes)) {
    const cache = {};
    for (const [provider, minutes] of Object.entries(raw.cacheMinutes)) {
      if (provider !== "__proto__" && pos(minutes) !== null) cache[provider] = minutes;
    }
    if (Object.keys(cache).length) out.cacheMinutes = cache;
  }
  return Object.keys(out).length ? out : null;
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

const DEFAULT_USER_NAME = "The user";

/** The name `notify user --name` saved (`notify list` shows it; no wake uses it since the step-in wake was retired). */
export function notifyUserName(config) {
  return config?.userName ?? DEFAULT_USER_NAME;
}

/** file -> { id, data }: the last parse of a notify config file, while it is the same one (readJsonCached). */
const parsedConfigs = new Map();

/**
 * The normalized config. The watcher reads it on every evaluate pass, so the parse is kept until the file changes (a
 * stat per call); the normalized config is built per call, so what a caller gets is its own to change.
 */
export function readNotifyConfig(deps = {}) {
  return normalizeNotifyConfig(readJsonCached(parsedConfigs, configFile(deps), (file) => readJsonSafe(file, () => null)).data);
}

/**
 * A bot's entry, by its agent ID (kept lower-case). Matched case-insensitively, as names were before `bot migrate`
 * moved them to IDs (and Windows paths are case-insensitive).
 */
export function findBotConfig(config, botId) {
  const bots = config?.bots ?? {};
  if (bots[botId]) return bots[botId];
  const lower = String(botId).toLowerCase();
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
  }, { lockWaitMs: deps.lockWaitMs });
}

function existingName(bots, botId) {
  const lower = botId.toLowerCase();
  return Object.keys(bots).find((n) => n.toLowerCase() === lower) ?? botId;
}

/**
 * Save a bot's webhook, validated by its connector (`key` is whatever secret was pasted: the grokbot key, or the
 * signing secret of an openbot bot or one with `sign`). A `grokbot` entry is stored as it always was, with no `type`; any other has its `type`.
 */
export function setBotNotifyConfig(botId, { url, key, header, sign, connector }, deps = {}) {
  const notifier = setupConnector(connector, { header, sign });
  const config = notifier.fromSetup({ url, key, header, sign });
  const entry = notifier.type === DEFAULT_CONNECTOR ? config : { type: notifier.type, ...config };
  updateRawConfig((data) => {
    data.bots[existingName(data.bots, botId)] = entry;
  }, deps);
  return describeBotConfig(botId, entry);
}

export function setNotifyUserName(name, deps = {}) {
  const clean = String(name ?? "").trim();
  if (!clean || clean.length > 60 || /[\r\n]/.test(clean)) throw new Error("notify user needs --name <1-60 characters>");
  updateRawConfig((data) => {
    data.userName = clean;
  }, deps);
  return clean;
}

/** `{ <bot>: percent | null }` kept from a notify.json section: whole percents 1-99, or null (off). */
function percentMap(raw) {
  const out = {};
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [name, v] of Object.entries(raw)) if (v === null || (Number.isInteger(v) && v >= 1 && v <= 99)) out[name] = v;
  }
  return out;
}

/**
 * Set a bot's 5-hour (`pauseAt`) and weekly (`pauseAtWeekly`) default low-usage pause thresholds in one write
 * (`notify pause-at --percent <n> --weekly <n>`): both are saved or neither. One left `undefined` stays as it is;
 * null stores an explicit off (overriding the dispatcher default).
 */
export function setBotPauseThresholds(botId, { pauseAt, pauseAtWeekly } = {}, deps = {}) {
  updateRawConfig((data) => {
    const lower = String(botId).toLowerCase();
    for (const [section, percent] of [["pauseAt", pauseAt], ["pauseAtWeekly", pauseAtWeekly]]) {
      if (percent === undefined) continue;
      if (!data[section] || typeof data[section] !== "object" || Array.isArray(data[section])) data[section] = {};
      for (const name of Object.keys(data[section])) if (name.toLowerCase() === lower) delete data[section][name];
      data[section][botId] = percent === null ? null : percent;
    }
  }, deps);
}

/**
 * Change a bot's wake policy (`notify wake`): `changes` fields are set (an `undefined` one is left as it is),
 * `reset` drops the bot's entry first. Returns the bot's entry as stored (null when it has none).
 */
export function setBotWakeSettings(botId, changes = {}, { reset = false } = {}, deps = {}) {
  let stored = null;
  updateRawConfig((data) => {
    if (!data.wake || typeof data.wake !== "object" || Array.isArray(data.wake)) data.wake = {};
    const lower = String(botId).toLowerCase();
    let prev = {};
    for (const name of Object.keys(data.wake)) {
      if (name.toLowerCase() !== lower) continue;
      prev = data.wake[name] ?? {};
      delete data.wake[name];
    }
    const next = { ...(reset ? {} : normalizeWakeSettings(prev) ?? {}) };
    for (const [field, value] of Object.entries(changes)) if (value !== undefined) next[field] = value;
    stored = normalizeWakeSettings(next);
    if (stored) data.wake[botId] = stored;
    if (!Object.keys(data.wake).length) delete data.wake;
  }, deps);
  return stored;
}

export function removeBotNotifyConfig(botId, deps = {}) {
  return updateRawConfig((data) => {
    const name = existingName(data.bots, botId);
    if (!data.bots[name]) return false;
    delete data.bots[name];
    return true;
  }, deps);
}

/** The notify.json sections keyed by bot: its webhook entry, its wake policy and its default pause thresholds. */
const BOT_KEYED_SECTIONS = ["bots", "wake", "pauseAt", "pauseAtWeekly"];

/**
 * `bot migrate`: move a bot's notify.json entries (webhook with its key and header, wake policy, pause threshold)
 * from its old name (matched case-insensitively) to its agent ID, as they are. A section where the ID already has
 * an entry and the old name has one too is a conflict: nothing is changed and `conflicts` names the sections.
 * `dryRun` only reports. Returns which sections moved (never an entry's contents, so never the key).
 * @returns {{ moved: string[], conflicts: string[] }}
 */
export function moveBotNotifyEntries(oldName, botId, { dryRun = false } = {}, deps = {}) {
  const plan = (data) => {
    const moved = [];
    const conflicts = [];
    const lower = String(oldName).toLowerCase();
    for (const section of BOT_KEYED_SECTIONS) {
      const map = data?.[section];
      if (!map || typeof map !== "object" || Array.isArray(map)) continue;
      // Keys are matched case-insensitively (findBotConfig), the ID's too: any spelling of it already there is a conflict.
      const idLower = String(botId).toLowerCase();
      const olds = Object.keys(map).filter((k) => k.toLowerCase() === lower && k.toLowerCase() !== idLower);
      if (!olds.length) continue;
      if (Object.keys(map).some((k) => k.toLowerCase() === idLower) || olds.length > 1) conflicts.push(section);
      else moved.push(section);
    }
    return { moved, conflicts, lower };
  };
  if (dryRun) {
    const { moved, conflicts } = plan(readJsonSafe(configFile(deps), () => null));
    return { moved, conflicts };
  }
  let out = { moved: [], conflicts: [] };
  updateRawConfig((data) => {
    const { moved, conflicts, lower } = plan(data);
    out = { moved, conflicts };
    if (conflicts.length || !moved.length) return false;
    for (const section of moved) {
      const map = data[section];
      const old = Object.keys(map).find((k) => k.toLowerCase() === lower);
      map[botId] = map[old];
      delete map[old];
    }
    return true;
  }, deps);
  return out;
}

/** Safe description from the bot's connector (grokbot: host only, never the path, query, or key). */
export function describeBotConfig(botId, entry) {
  if (!entry) return { bot: botId, configured: false };
  const notifier = entry.error ? null : getNotifier(connectorType(entry));
  if (!notifier) return { bot: botId, configured: true, connector: connectorType(entry), error: entry.error ?? unknownConnectorError(entry) };
  return { bot: botId, configured: true, ...notifier.describe(entry) };
}

/** A bot as a listing shows it (`notify list`, the setup page's status): its description, always with its connector. */
export function describeListedBot(botId, entry) {
  return { connector: connectorType(entry), ...describeBotConfig(botId, entry) };
}
