import { botsFilePath } from "../paths.js";
import { readJsonSafe, updateJsonFile } from "../json-store.js";

/**
 * Who the bots are. A bot is known by its Grok Bot agent ID, a UUID that never changes when the bot is renamed
 * (and is not a secret): `--bot <id>`, its data files (`<id>.sent.json`, …), its threads in the thread store and its notify.json entries all
 * use it. Its display name is kept once, here, in ~/.grokbot-dispatcher/bots.json:
 *   `{ "bots": { "<id>": { "name": "CoreBot", "worktreeTag": "CoreBot", "updatedAt": "…" } } }`
 * `name` goes in front of its thread titles ("CoreBot · Fix tests") and in the `threads`/`sessions` output and the
 * setup page; `--bot-name` on any command sets it (a rename is just that). `worktreeTag` names the bot's worktree
 * folders (`<repo>-wt-<tag>-<n>`): `bot migrate` sets it to the bot's old name so the folders it already has stay
 * its own; a bot with none uses the first 8 characters of its ID. A rename never changes it (folders don't move).
 */

/** A Grok Bot agent ID: a UUID (any case on input; kept lower-case). */
const BOT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Longest display name. */
export const BOT_NAME_MAX = 64;

function codedError(message, code, hint) {
  const err = new Error(message);
  err.code = code;
  if (hint) err.hint = hint;
  return err;
}

export function isBotId(raw) {
  return typeof raw === "string" && BOT_ID_RE.test(raw.trim());
}

/** The bot's agent ID, lower-case; throws `bot-id-invalid` for anything that isn't one (a bot's old name, say). */
export function parseBotId(raw) {
  if (isBotId(raw)) return raw.trim().toLowerCase();
  throw codedError(
    `--bot takes the bot's Grok Bot agent ID (a UUID: 8-4-4-4-12 hex digits), not "${String(raw ?? "").slice(0, 80)}"`,
    "bot-id-invalid",
    "Each Grok Bot can read its own agent ID. A bot set up by name moves its data once with `grokbot-dispatcher bot migrate --name <old name> --id <agent id>`.",
  );
}

/**
 * A display name as typed: 1-64 characters, no line breaks or other control characters, and no " · " (it
 * separates the name from the rest of a thread title). Throws `bot-name-invalid`.
 */
export function validateBotName(raw) {
  const name = String(raw ?? "").trim();
  if (!name || name.length > BOT_NAME_MAX || /[\u0000-\u001f\u007f·]/.test(name)) {
    throw codedError(`A bot name must be 1-${BOT_NAME_MAX} characters, with no line breaks and no "·"`, "bot-name-invalid");
  }
  return name;
}

/** Every bot entry, by ID (an unreadable file reads as none). */
export function readBots(deps = {}) {
  const data = readJsonSafe(deps.botsFile ?? botsFilePath());
  const raw = data?.bots && typeof data.bots === "object" && !Array.isArray(data.bots) ? data.bots : {};
  const out = {};
  for (const [id, entry] of Object.entries(raw)) {
    if (!isBotId(id) || !entry || typeof entry !== "object") continue;
    out[id.toLowerCase()] = {
      ...(typeof entry.name === "string" && entry.name ? { name: entry.name } : {}),
      ...(typeof entry.worktreeTag === "string" && entry.worktreeTag ? { worktreeTag: entry.worktreeTag } : {}),
    };
  }
  return out;
}

/** The bot's display name, or null when none was ever given. */
export function botDisplayName(botId, deps = {}) {
  if (!botId) return null;
  return readBots(deps)[String(botId).toLowerCase()]?.name ?? null;
}

/** The name to show for a bot: its display name, else its ID. */
export function botLabel(botId, deps = {}) {
  return botDisplayName(botId, deps) ?? botId;
}

/** What the bot's worktree folders are named after (see the top of this file). */
export function botWorktreeTag(botId, deps = {}) {
  const id = String(botId).toLowerCase();
  return readBots(deps)[id]?.worktreeTag ?? id.slice(0, 8);
}

/**
 * Locked change of one bot's entry: `fn(entry)` edits a copy (`{}` for a new bot). Returns the entry as stored.
 */
export function updateBotEntry(botId, fn, deps = {}) {
  const id = parseBotId(botId);
  let stored = null;
  updateJsonFile(
    deps.botsFile ?? botsFilePath(),
    (data) => {
      if (!data.bots || typeof data.bots !== "object" || Array.isArray(data.bots)) data.bots = {};
      const prev = data.bots[id] && typeof data.bots[id] === "object" ? data.bots[id] : {};
      const next = { ...prev };
      fn(next);
      next.updatedAt = deps.nowIso ?? new Date().toISOString();
      data.bots[id] = next;
      stored = next;
    },
    { ...deps, empty: () => ({ bots: {} }) },
  );
  return stored;
}

/**
 * Set the bot's display name (`--bot-name`; a rename is the same call). Nothing is written when it is unchanged.
 * @returns {{ name: string, previous: string | null, changed: boolean }}
 */
export function setBotName(botId, rawName, deps = {}) {
  const id = parseBotId(botId);
  const name = validateBotName(rawName);
  const previous = botDisplayName(id, deps);
  if (previous === name) return { name, previous, changed: false };
  updateBotEntry(id, (e) => {
    e.name = name;
  }, deps);
  return { name, previous, changed: true };
}
