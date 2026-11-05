/**
 * Per-bot wake policy: how eagerly the watcher wakes a bot (lib/watcher/core/). Kept in notify.json as
 * `"wake": { "<bot>": { "wakePolicy": "act" | "all", "settleSeconds": <n>, "poolSeconds": <n>, "resend": "input-only" | "all" | "off" } }`.
 * Pure: it reads a parsed config and talks to no backend.
 *
 * - `act` (the default): wake only when the bot has something to act on. A run end goes out only once the
 *   thread has stayed in it for `settleSeconds` (default 45), and an end the thread moved past meanwhile
 *   (the agent carried on by itself) is folded into the next wake (`foldedEnds`) instead of waking the bot
 *   on its own. So are notices it needn't act on (lib/watcher/core/notices.js): a run that only compacted the
 *   thread, a `limit` stop T3 resumes by itself and a low-usage pause the watcher resumes. Only questions and
 *   approvals the bot can answer are re-sent while unread (`resend: "input-only"`). Its wakes are pooled across
 *   threads (`poolSeconds`: settings.json's `wakePoolSeconds`, else 30): any wake due while another of the bot's
 *   threads has an end due within that window waits for it, and goes out inside that wake (its `pooled` block,
 *   lib/watcher/core/groups.js), so the bot handles both in one turn.
 * - `all`: every run end and notice at once (settleSeconds 0, poolSeconds 0), every unread wake re-sent (`resend: "all"`).
 * `settleSeconds`, `poolSeconds` and `resend` override what the policy picks.
 */

export const WAKE_POLICIES = Object.freeze(["act", "all"]);
export const RESEND_MODES = Object.freeze(["input-only", "all", "off"]);
export const DEFAULT_WAKE_POLICY = "act";
export const DEFAULT_SETTLE_SECONDS = 45;
export const MAX_SETTLE_SECONDS = 600;
export const DEFAULT_POOL_SECONDS = 30;
export const MAX_POOL_SECONDS = 600;

/** What each policy picks when the bot's entry doesn't say. */
const POLICY_DEFAULTS = Object.freeze({
  act: Object.freeze({ settleSeconds: DEFAULT_SETTLE_SECONDS, poolSeconds: DEFAULT_POOL_SECONDS, resend: "input-only" }),
  all: Object.freeze({ settleSeconds: 0, poolSeconds: 0, resend: "all" }),
});

/** A settle time in whole seconds (0 … MAX_SETTLE_SECONDS), else undefined. */
export function parseSettleSeconds(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > MAX_SETTLE_SECONDS) return undefined;
  return n;
}

/** A pool window in whole seconds (0 … MAX_POOL_SECONDS; 0 is no pooling), else undefined. */
export function parsePoolSeconds(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > MAX_POOL_SECONDS) return undefined;
  return n;
}

/**
 * The dispatcher's default pool window (settings.json's `wakePoolSeconds`, a parsed settings object): whole seconds,
 * 0 … MAX_POOL_SECONDS (0: no pooling), else undefined (not set or unusable: DEFAULT_POOL_SECONDS).
 */
export function defaultPoolSeconds(settings) {
  return parsePoolSeconds(settings && typeof settings === "object" ? settings.wakePoolSeconds : undefined);
}

/** The usable fields of one bot's wake entry (unknown or invalid values dropped); null when none is left. */
export function normalizeWakeSettings(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = {};
  if (WAKE_POLICIES.includes(raw.wakePolicy)) out.wakePolicy = raw.wakePolicy;
  const settle = parseSettleSeconds(raw.settleSeconds);
  if (settle !== undefined) out.settleSeconds = settle;
  const pool = parsePoolSeconds(raw.poolSeconds);
  if (pool !== undefined) out.poolSeconds = pool;
  if (RESEND_MODES.includes(raw.resend)) out.resend = raw.resend;
  return Object.keys(out).length ? out : null;
}

/** The bot's own wake entry in a parsed notify config (bot names match case-insensitively, as for webhooks). */
export function botWakeSettings(config, bot) {
  const wake = config?.wake ?? {};
  if (wake[bot]) return wake[bot];
  const lower = String(bot).toLowerCase();
  for (const [name, entry] of Object.entries(wake)) if (name.toLowerCase() === lower) return entry;
  return null;
}

/**
 * The wake policy in force for `bot`: its notify.json entry, else `defaults` (the watcher core's
 * `deps.wakeDefaults`), else `act`. Each field falls back on its own. `poolDefault`: the dispatcher's own pool window
 * (settings.json's `wakePoolSeconds`, see defaultPoolSeconds), which takes the place of DEFAULT_POOL_SECONDS for a bot
 * on `act` that set no `poolSeconds` of its own; `all` keeps its 0 (every wake at once).
 * @returns {{ wakePolicy: "act" | "all", settleSeconds: number, settleMs: number, poolSeconds: number, poolMs: number, resend: "input-only" | "all" | "off" }}
 */
export function resolveWakePolicy(config, bot, defaults, poolDefault) {
  const own = botWakeSettings(config, bot) ?? {};
  const base = normalizeWakeSettings(defaults) ?? {};
  const wakePolicy = own.wakePolicy ?? base.wakePolicy ?? DEFAULT_WAKE_POLICY;
  const pool = parsePoolSeconds(poolDefault);
  const preset = wakePolicy === "act" && pool !== undefined ? { ...POLICY_DEFAULTS.act, poolSeconds: pool } : POLICY_DEFAULTS[wakePolicy];
  // An explicit setting of the bot's wins; the defaults' own settings only when the bot keeps their policy.
  const inherit = (field) => own[field] ?? (own.wakePolicy === undefined || own.wakePolicy === base.wakePolicy ? base[field] : undefined) ?? preset[field];
  const settleSeconds = inherit("settleSeconds");
  const poolSeconds = inherit("poolSeconds");
  return { wakePolicy, settleSeconds, settleMs: settleSeconds * 1000, poolSeconds, poolMs: poolSeconds * 1000, resend: inherit("resend") };
}
