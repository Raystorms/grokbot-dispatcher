/**
 * Shared model-to-usage-window mapping and unrounded remaining-percent helper used by
 * `pick` (lib/usage/pick.js), low-usage graceful pause (lib/usage/pause/policy.js) and
 * pre-launch floor checks (lib/usage/held-launches.js).
 *
 * Windows are matched strictly by `id` (never by label):
 * - Claude (`claudeAgent`): `five_hour` (session), `seven_day` (weekly)
 * - Codex (`codex`): `primary` (session), `secondary` (weekly)
 * - Antigravity Gemini models: `gemini-5h` (session), `gemini-weekly` (weekly)
 * - Antigravity Claude/GPT models: `3p-5h` (session), `3p-weekly` (weekly)
 */

import { clamp } from "./numbers.js";

const GEMINI_MODEL_RE = /gemini/i;

/** A provider's own name for its kind, as `usage` and a wake's usage block call it: `claude` is the `claudeAgent` driver. */
const PROVIDER_ALIASES = { claude: "claudeagent" };

/**
 * A provider kind as one comparable key: lowercased, `claude` (the usage block's name) taken as `claudeAgent`'s. The
 * pick (grouping accounts, the blocked list) and the window mapping compare providers only through this.
 */
export function normalizeProvider(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const lower = raw.trim().toLowerCase();
  return PROVIDER_ALIASES[lower] ?? lower;
}

/**
 * The provider kind of `(instanceId, provider)`, normalized, in the pick's order (lib/usage/pick-accounts.js
 * accountProvider): `settings.json`'s `pick.accounts.<instance>.provider` (in `config.accounts`), else `provider` (an
 * account's driver, or a wake usage block's provider key), else null. A second account (`claude-work`) has no window
 * mapping of its own: it takes its provider's.
 */
function providerKind(instanceId, provider, config) {
  return normalizeProvider(config?.accounts?.[instanceId]?.provider) ?? normalizeProvider(provider);
}

/** Whether Codex's multi-snapshot `<limit>:<id>` windows apply: a Codex instance or any account of the Codex provider. */
export function codexWindows(instanceId, provider = null, config = null) {
  const inst = typeof instanceId === "string" ? instanceId.trim().toLowerCase() : "";
  return inst === "codex" || providerKind(instanceId, provider, config) === "codex";
}

function configuredWindows(c) {
  const ids = [c.sessionWindowId, c.weeklyWindowId].filter(Boolean);
  return ids.length ? { sessionWindowId: c.sessionWindowId ?? null, weeklyWindowId: c.weeklyWindowId ?? null, windowIds: ids } : null;
}

/** The windows a candidate in `config` gives `model`: one naming this instance, else one of the same provider kind. */
function windowsFromConfig(config, instLower, kind, modLower) {
  const all = [...Object.values(config.difficulties ?? {}), ...Object.values(config.roles ?? {})].filter(Array.isArray).flat();
  const sameModel = all.filter((c) => c?.model?.toLowerCase() === modLower);
  for (const c of sameModel) {
    const found = c.instance?.toLowerCase() === instLower ? configuredWindows(c) : null;
    if (found) return found;
  }
  if (!kind) return null;
  for (const c of sameModel) {
    const found = normalizeProvider(c.provider ?? c.instance) === kind ? configuredWindows(c) : null;
    if (found) return found;
  }
  return null;
}
const THIRD_PARTY_MODEL_RE = /claude|sonnet|opus|haiku|gpt|\bo[1-9]\b/i;

/**
 * Unrounded remaining percent for a usage window: prefers raw `usedPercent` when present so
 * floors and pace math are never distorted by rounded `remainingPercent` (e.g. 85.4% used is
 * 14.6% left, below a 15% floor). Also accepts `percentLeft` (wake usage block format).
 * Returns `null` when usage is missing or non-numeric.
 */
export function windowRemainingPercent(w) {
  if (!w || typeof w !== "object") return null;
  if (Number.isFinite(w.usedPercent)) return clamp(100 - w.usedPercent, 0, 100);
  if (w.usedPercent !== undefined) return null;
  if (Number.isFinite(w.remainingPercent)) return clamp(w.remainingPercent, 0, 100);
  if (Number.isFinite(w.percentLeft)) return clamp(w.percentLeft, 0, 100);
  return null;
}

/**
 * Resolve `{ sessionWindowId, weeklyWindowId, windowIds }` for `(instanceId, model)`.
 * Checks any configured candidates in `config` (`difficulties` and `roles`) first, then
 * falls back to the canonical provider/model family mapping. `provider`: the instance's provider kind (an account's
 * driver), so a second account of a provider maps as its first does. Returns `null` when the
 * instance or Antigravity model family cannot be determined (caller keeps all windows).
 */
export function windowsForModel(instanceId, model, config = null, provider = null) {
  const inst = typeof instanceId === "string" ? instanceId.trim() : "";
  const instLower = inst.toLowerCase();
  const mod = typeof model === "string" ? model.trim() : "";
  const kind = providerKind(inst, provider, config);

  if (config && inst && mod) {
    const found = windowsFromConfig(config, instLower, kind, mod.toLowerCase());
    if (found) return found;
  }

  const family = ["claudeagent", "claude", "codex", "antigravity"].includes(instLower) ? instLower : kind;
  if (family === "claudeagent" || family === "claude") {
    return { sessionWindowId: "five_hour", weeklyWindowId: "seven_day", windowIds: ["five_hour", "seven_day"] };
  }
  if (family === "codex") {
    return { sessionWindowId: "primary", weeklyWindowId: "secondary", windowIds: ["primary", "secondary"] };
  }
  if (family === "antigravity") {
    if (!mod) return null;
    if (GEMINI_MODEL_RE.test(mod)) {
      return { sessionWindowId: "gemini-5h", weeklyWindowId: "gemini-weekly", windowIds: ["gemini-5h", "gemini-weekly"] };
    }
    if (THIRD_PARTY_MODEL_RE.test(mod)) {
      return { sessionWindowId: "3p-5h", weeklyWindowId: "3p-weekly", windowIds: ["3p-5h", "3p-weekly"] };
    }
    return null;
  }
  return null;
}

/**
 * Whether window id `id` matches expected id `expected` (exact match, or Codex multi-snapshot
 * prefixed form `<limit>:primary` / `<limit>:secondary` when `allowPrefix` is true).
 */
export function windowIdMatches(id, expected, { allowPrefix = false } = {}) {
  if (typeof id !== "string" || typeof expected !== "string" || !expected) return false;
  return id === expected || (allowPrefix && id.endsWith(`:${expected}`));
}

/**
 * Filter `windows` to only those that apply to `(instanceId, model)`. When no model-to-window
 * mapping applies (unknown instance, or Antigravity with no model name), returns `windows` as-is.
 * For Codex, matches both `primary`/`secondary` and multi-snapshot prefixed `<limit>:primary`/`<limit>:secondary`.
 */
export function filterWindowsForModel(windows, { instanceId, model, config = null, provider = null } = {}) {
  const list = Array.isArray(windows) ? windows : [];
  const mapping = windowsForModel(instanceId, model, config, provider);
  if (!mapping) return list;
  const allowPrefix = codexWindows(instanceId, provider, config);
  return list.filter((w) => w && mapping.windowIds.some((expected) => windowIdMatches(w.id, expected, { allowPrefix })));
}

/** A window id that names a weekly window when no model mapping applies (`seven_day`, `gemini-weekly`, `<limit>:secondary`). */
const WEEKLY_ID_RE = /(?:^|[:_-])(?:seven_day|weekly|secondary)$/i;

/**
 * Whether a usage window is the `weekly` one or the 5-hour `session` one, for the two low-usage pause thresholds
 * (lib/usage/pause/policy.js) and the pre-launch floor (lib/usage/held-launches.js). The model mapping decides first
 * (its `weeklyWindowId` / `sessionWindowId`, as `pick` reads them), then the window's own `kind` (`weekly`), then a
 * weekly-looking id (whatever other kind it reports: a pooled weekly window may say `session`). Anything else, including a kind no provider reports today (a monthly or a per-minute one), is
 * `session`: it follows the 5-hour threshold, the stricter of the two by default, so an unknown window pauses early
 * rather than late.
 * @returns {"session" | "weekly"}
 */
export function windowScope(w, { instanceId, model, config = null, provider = null } = {}) {
  const mapping = windowsForModel(instanceId, model, config, provider);
  const allowPrefix = codexWindows(instanceId, provider, config);
  if (mapping?.weeklyWindowId && windowIdMatches(w?.id, mapping.weeklyWindowId, { allowPrefix })) return "weekly";
  if (mapping?.sessionWindowId && windowIdMatches(w?.id, mapping.sessionWindowId, { allowPrefix })) return "session";
  if (typeof w?.kind === "string" && w.kind.trim().toLowerCase() === "weekly") return "weekly";
  if (typeof w?.id === "string" && WEEKLY_ID_RE.test(w.id)) return "weekly";
  return "session";
}
