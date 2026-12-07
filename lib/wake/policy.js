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
 *   Approval wakes wait `approvalPoolSeconds` (default 5) from the request, so approvals a thread asks for close
 *   together go out as one wake that lists them all (`approvals`). A thread that sends more than `capWakes` wakes
 *   (default 3) within `capWindowSeconds` (default 300) has the rest held, and one combined wake goes out at the end
 *   of the window, saying how many were folded into it (`capped`; lib/watcher/core/cap.js).
 * - `all`: every run end and notice at once (settleSeconds 0, poolSeconds 0, approvalPoolSeconds 0, no cap), every
 *   unread wake re-sent (`resend: "all"`).
 * `settleSeconds`, `poolSeconds`, `approvalPoolSeconds`, `capWakes`, `capWindowSeconds` and `resend` override what the
 * policy picks. `capWakes` 0 turns the cap off.
 *
 * Wake filters (FILTER_FIELDS and `settledFinal`; on under `act`, off under `all`, each overridable): they cut wakes
 * with nothing for the bot to decide, never a failure, question, approval, stall or other wake it must act on.
 * - `settleAfterWork`: a `completed` held for pending work (a delegated task, a background command) waits out the
 *   settle window again from when that work ended, so a turn the work's result starts folds it (settle.js).
 * - `holdWhileQueued`: a `completed` with a follow-up queued behind it (not started) waits for that follow-up, up to
 *   the stall window, instead of going out once its settle window passes (lib/watcher/core/gates/queued.js).
 * - `nudgeEarlyEnd`: a `completed` turn that ended mid-step with no final message (a provider that stopped mid-fetch)
 *   is sent NUDGE_MESSAGE once instead of waking the bot; ending early again wakes it (`earlyEnd`; delivery.js).
 * - `dropAfterStop`: while the bot's `stop` of a thread stands (no `send` or `unsettle` since, nobody wrote in it), a
 *   finished turn's wake about it is dropped, whatever moment it is about; never a failure or stall (stale.js).
 * - `settledFinal`: `"drop"` drops a settled thread's `completed` final wake that awaits nothing, unless a merge the bot queued for its PR is still to
 *   report (its `merge-result` tells the bot), its wake group carries it, or the thread settled itself in that last turn (not the bot, nor a
 *   merge it was told of); `"send"` sends it (lib/watcher/core/gates/settled-final.js).
 * - `groupMerges`: a wake group's members' succeeded `merge-when-green` merges are held while the group still works or
 *   merges, then folded into the group's one wake (`merges`); a member with a merge in progress counts as working and
 *   one settled by its merge stays held for the group (groups.js, lib/watcher/merge-watch.js).
 */

export const WAKE_POLICIES = Object.freeze(["act", "all"]);
export const RESEND_MODES = Object.freeze(["input-only", "all", "off"]);
export const DEFAULT_WAKE_POLICY = "act";
export const DEFAULT_SETTLE_SECONDS = 45;
export const MAX_SETTLE_SECONDS = 600;
export const DEFAULT_POOL_SECONDS = 30;
export const MAX_POOL_SECONDS = 600;
export const DEFAULT_APPROVAL_POOL_SECONDS = 5;
export const MAX_APPROVAL_POOL_SECONDS = 120;
export const DEFAULT_CAP_WAKES = 3;
export const MAX_CAP_WAKES = 100;
export const DEFAULT_CAP_WINDOW_SECONDS = 300;
export const MIN_CAP_WINDOW_SECONDS = 30;
export const MAX_CAP_WINDOW_SECONDS = 3600;
/** The on/off wake filters (see above). */
export const FILTER_FIELDS = Object.freeze(["settleAfterWork", "holdWhileQueued", "nudgeEarlyEnd", "dropAfterStop", "groupMerges"]);
export const SETTLED_FINAL_MODES = Object.freeze(["drop", "send"]);
/** What a thread whose turn ended early is sent, once (nudgeEarlyEnd). */
export const NUDGE_MESSAGE = "Continue where you left off.";

/** What each policy picks when the bot's entry doesn't say. */
const POLICY_DEFAULTS = Object.freeze({
  act: Object.freeze({
    settleSeconds: DEFAULT_SETTLE_SECONDS,
    poolSeconds: DEFAULT_POOL_SECONDS,
    approvalPoolSeconds: DEFAULT_APPROVAL_POOL_SECONDS,
    capWakes: DEFAULT_CAP_WAKES,
    capWindowSeconds: DEFAULT_CAP_WINDOW_SECONDS,
    resend: "input-only",
    settleAfterWork: true,
    holdWhileQueued: true,
    nudgeEarlyEnd: true,
    dropAfterStop: true,
    settledFinal: "drop",
    groupMerges: true,
  }),
  all: Object.freeze({
    settleSeconds: 0,
    poolSeconds: 0,
    approvalPoolSeconds: 0,
    capWakes: 0,
    capWindowSeconds: DEFAULT_CAP_WINDOW_SECONDS,
    resend: "all",
    settleAfterWork: false,
    holdWhileQueued: false,
    nudgeEarlyEnd: false,
    dropAfterStop: false,
    settledFinal: "send",
    groupMerges: false,
  }),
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

/** Whole seconds in `min` … `max`, else undefined. */
function wholeSeconds(raw, min, max) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) return undefined;
  return n;
}

/** How long an approval wake waits for more approvals of its thread: whole seconds, 0 … MAX_APPROVAL_POOL_SECONDS (0: none), else undefined. */
export const parseApprovalPoolSeconds = (raw) => wholeSeconds(raw, 0, MAX_APPROVAL_POOL_SECONDS);

/** Wakes a thread may send per cap window: a whole number, 0 … MAX_CAP_WAKES (0: no cap), else undefined. */
export const parseCapWakes = (raw) => wholeSeconds(raw, 0, MAX_CAP_WAKES);

/** The cap window: whole seconds, MIN_CAP_WINDOW_SECONDS … MAX_CAP_WINDOW_SECONDS, else undefined. */
export const parseCapWindowSeconds = (raw) => wholeSeconds(raw, MIN_CAP_WINDOW_SECONDS, MAX_CAP_WINDOW_SECONDS);

/**
 * The dispatcher's default pool window (settings.json's `wakePoolSeconds`, a parsed settings object): whole seconds,
 * 0 … MAX_POOL_SECONDS (0: no pooling), else undefined (not set or unusable: DEFAULT_POOL_SECONDS).
 */
export function defaultPoolSeconds(settings) {
  return parsePoolSeconds(settings && typeof settings === "object" ? settings.wakePoolSeconds : undefined);
}

/** An on/off setting: a boolean, or `on` / `off` / `true` / `false` (any case); else undefined. */
export function parseOnOff(raw) {
  if (typeof raw === "boolean") return raw;
  const s = String(raw ?? "").trim().toLowerCase();
  if (s === "on" || s === "true") return true;
  if (s === "off" || s === "false") return false;
  return undefined;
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
  const approvalPool = parseApprovalPoolSeconds(raw.approvalPoolSeconds);
  if (approvalPool !== undefined) out.approvalPoolSeconds = approvalPool;
  const capWakes = parseCapWakes(raw.capWakes);
  if (capWakes !== undefined) out.capWakes = capWakes;
  const capWindow = parseCapWindowSeconds(raw.capWindowSeconds);
  if (capWindow !== undefined) out.capWindowSeconds = capWindow;
  if (RESEND_MODES.includes(raw.resend)) out.resend = raw.resend;
  for (const f of FILTER_FIELDS) if (typeof raw[f] === "boolean") out[f] = raw[f];
  if (SETTLED_FINAL_MODES.includes(raw.settledFinal)) out.settledFinal = raw.settledFinal;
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
 * @returns {{ wakePolicy: "act" | "all", settleSeconds: number, settleMs: number, poolSeconds: number, poolMs: number, approvalPoolSeconds: number,
 *   approvalPoolMs: number, capWakes: number, capWindowSeconds: number, capWindowMs: number, resend: "input-only" | "all" | "off",
 *   settleAfterWork: boolean, holdWhileQueued: boolean, nudgeEarlyEnd: boolean, dropAfterStop: boolean, settledFinal: "drop" | "send",
 *   groupMerges: boolean }}
 */
export function resolveWakePolicy(config, bot, defaults, poolDefault) {
  const own = normalizeWakeSettings(botWakeSettings(config, bot)) ?? {};
  const base = normalizeWakeSettings(defaults) ?? {};
  const wakePolicy = own.wakePolicy ?? base.wakePolicy ?? DEFAULT_WAKE_POLICY;
  const pool = parsePoolSeconds(poolDefault);
  const preset = wakePolicy === "act" && pool !== undefined ? { ...POLICY_DEFAULTS.act, poolSeconds: pool } : POLICY_DEFAULTS[wakePolicy];
  // An explicit setting of the bot's wins; the defaults' own settings only when the bot keeps their policy.
  const inherit = (field) => own[field] ?? (own.wakePolicy === undefined || own.wakePolicy === base.wakePolicy ? base[field] : undefined) ?? preset[field];
  const settleSeconds = inherit("settleSeconds");
  const poolSeconds = inherit("poolSeconds");
  const approvalPoolSeconds = inherit("approvalPoolSeconds");
  const capWakes = inherit("capWakes");
  const capWindowSeconds = inherit("capWindowSeconds");
  return {
    wakePolicy,
    settleSeconds,
    settleMs: settleSeconds * 1000,
    poolSeconds,
    poolMs: poolSeconds * 1000,
    approvalPoolSeconds,
    approvalPoolMs: approvalPoolSeconds * 1000,
    capWakes,
    capWindowSeconds,
    capWindowMs: capWindowSeconds * 1000,
    resend: inherit("resend"),
    ...Object.fromEntries(FILTER_FIELDS.map((f) => [f, inherit(f)])),
    settledFinal: inherit("settledFinal"),
  };
}
