import { envValue } from "../env.js";

/**
 * Wake groups: a bot links threads whose next step needs all of them done (launch --group, or `group`). A member's
 * `completed` wake is held while another member still works, and the last member's wake carries every held one
 * (lib/watcher/core/groups.js). Pure: names, the hold cap and the group key; the watcher does the holding.
 */

/** A group name: 1-60 letters, digits, `.`, `_` or `-`, starting with a letter or digit. */
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/;

/** `raw` as a group name; throws on anything else. `off` / `none` (any case) leave the group: null. */
export function parseGroupName(raw) {
  const s = String(raw ?? "").trim();
  if (/^(off|none)$/i.test(s)) return null;
  if (!NAME_RE.test(s)) throw new Error(`Invalid group name "${raw}" (1-60 letters, digits, ".", "_" or "-"; or off)`);
  return s;
}

/** One group per bot and name: names are matched case-insensitively, and only among one bot's threads. */
export const groupKey = (bot, name) => `${String(bot).toLowerCase()}|${String(name).toLowerCase()}`;

/** Default cap on holding a member's `completed` wake for the rest of its group. */
export const DEFAULT_GROUP_HOLD_MS = 60 * 60_000;
const GROUP_HOLD_MIN_MINUTES = 1;
const GROUP_HOLD_MAX_MINUTES = 12 * 60;

/**
 * The group hold cap in ms: `GROKBOT_DISPATCHER_GROUP_HOLD_MINUTES` (env) wins over `groupHoldMinutes` in notify.json,
 * else DEFAULT_GROUP_HOLD_MS. Clamped to 1 minute … 12 hours (a held wake must go out well before the day-old idle
 * reminder would); anything unusable means the default.
 */
export function resolveGroupHoldMs({ env = {}, config } = {}) {
  for (const raw of [envValue("GROUP_HOLD_MINUTES", env), config?.groupHoldMinutes]) {
    if (raw === undefined || raw === null || String(raw).trim() === "") continue;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) continue;
    return Math.round(Math.min(GROUP_HOLD_MAX_MINUTES, Math.max(GROUP_HOLD_MIN_MINUTES, n)) * 60_000);
  }
  return DEFAULT_GROUP_HOLD_MS;
}
