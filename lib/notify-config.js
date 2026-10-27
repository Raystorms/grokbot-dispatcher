import { readFileSync, mkdirSync, existsSync } from "node:fs";
import path from "node:path";
import { notifyConfigPath } from "./paths.js";
import { secureSecretFile } from "./auth.js";
import { readJsonForUpdate, withFileLock, writeAtomic } from "./json-store.js";

/**
 * Per-bot Grok Bot routine webhook config, stored outside the repo at
 * ~/.t3/bots/notify.json (user-only ACL). Shape:
 *   { "bots": { "<bot>": { "url": "https://…", "key": "<value>", "header": "Authorization" } },
 *     "userName": "…", "stallMinutes": 20, "jobHoldMinutes": 40, "pauseAt": { "<bot>": 15 } }
 * `pauseAt`: each bot's default low-usage pause threshold (percent left), for threads launched
 * without `--pause-at` (lib/usage-pause.js).
 * `key` is sent verbatim as the header value (it may already carry a scheme like "Bearer …"); a leading
 * "<header>: " (the whole pasted line) is stripped on save and on load.
 */
export const DEFAULT_KEY_HEADER = "Authorization";

const HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

function configFile(deps = {}) {
  return deps.configFile ?? notifyConfigPath();
}

export function validateWebhookUrl(raw) {
  const value = String(raw ?? "").trim();
  if (!value) throw new Error("Webhook URL is empty");
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Webhook URL is not a valid URL");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error("Webhook URL must use https:// (http:// only for localhost)");
  }
  return url.toString();
}

export function validateHeaderName(raw) {
  const value = String(raw ?? DEFAULT_KEY_HEADER).trim() || DEFAULT_KEY_HEADER;
  if (!HEADER_NAME_RE.test(value)) throw new Error(`Invalid header name "${value}"`);
  return value;
}

export function validateKey(raw) {
  const value = String(raw ?? "").trim();
  if (!value) throw new Error("Webhook key is empty");
  if (/[\r\n]/.test(value)) throw new Error("Webhook key must be a single line");
  return value;
}

/**
 * The routine panel copies the whole header line ("Authorization: Bearer <key>"). When the key starts with
 * "<name>:" and <name> is the header being sent (case-insensitive), drop the name and keep the value.
 */
export function stripHeaderPrefix(key, header) {
  const m = /^([^\s:]+)\s*:\s*(.*)$/.exec(key);
  if (m && m[1].toLowerCase() === header.toLowerCase()) {
    if (!m[2]) throw new Error("Webhook key is empty");
    return m[2];
  }
  return key;
}

/** Validate a pasted key against the header it will be sent in; accepts the bare value or the full header line. */
export function normalizeKey(raw, header) {
  return stripHeaderPrefix(validateKey(raw), validateHeaderName(header));
}

/** Normalize one bot entry; returns null when the entry is unusable. */
export function normalizeBotEntry(entry) {
  if (!entry || typeof entry !== "object") return null;
  try {
    const header = validateHeaderName(entry.header);
    return {
      url: validateWebhookUrl(entry.url),
      key: normalizeKey(entry.key, header),
      header,
    };
  } catch {
    return null;
  }
}

/** Parse the raw file text into { bots: { name: entry } }; invalid entries are dropped. */
export function parseNotifyConfig(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return { bots: {} };
  }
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
  // Per-bot default low-usage pause threshold: whole percents 1-99 only.
  const pauseAt = {};
  if (data?.pauseAt && typeof data.pauseAt === "object" && !Array.isArray(data.pauseAt)) {
    for (const [name, v] of Object.entries(data.pauseAt)) if (Number.isInteger(v) && v >= 1 && v <= 99) pauseAt[name] = v;
  }
  return {
    bots,
    ...(Object.keys(pauseAt).length ? { pauseAt } : {}),
    ...(userName ? { userName } : {}),
    ...(stallMinutes !== undefined ? { stallMinutes } : {}),
    ...(jobHoldMinutes !== undefined ? { jobHoldMinutes } : {}),
  };
}

export const DEFAULT_USER_NAME = "The user";

/** Name used in "<name> stepped in" (notify user --name). */
export function notifyUserName(config) {
  return config?.userName ?? DEFAULT_USER_NAME;
}

export function readNotifyConfig(deps = {}) {
  const file = configFile(deps);
  if (!existsSync(file)) return { bots: {} };
  try {
    return parseNotifyConfig(readFileSync(file, "utf8"));
  } catch {
    return { bots: {} };
  }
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
  writeAtomic(file, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  (deps.secureSecretFile ?? secureSecretFile)(file, deps);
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

export function removeBotNotifyConfig(botName, deps = {}) {
  return updateRawConfig((data) => {
    const name = existingName(data.bots, botName);
    if (!data.bots[name]) return false;
    delete data.bots[name];
    return true;
  }, deps);
}

/** Safe description: host only, never the path, query, or key. */
export function describeBotConfig(botName, entry) {
  if (!entry) return { bot: botName, configured: false };
  let host = null;
  try {
    host = new URL(entry.url).host;
  } catch {
    host = null;
  }
  return { bot: botName, configured: true, urlHost: host, header: entry.header, keySet: Boolean(entry.key) };
}
