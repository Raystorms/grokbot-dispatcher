/**
 * Shared model-to-usage-window mapping and unrounded remaining-percent helper used by
 * `pick` (lib/usage/pick.js), low-usage graceful pause (lib/usage/pause/policy.js) and
 * pre-launch floor checks (lib/usage/held-launches.js).
 *
 * Windows are matched strictly by `id` (never by label). Which windows each provider's models use, and which take
 * the multi-snapshot `<limit>:<id>` form, is in the provider table (lib/usage/providers.js).
 */

import { clamp } from "./numbers.js";
import { normalizeProvider, providerRow } from "./providers.js";

/**
 * The provider kind of `(instanceId, provider)`, normalized, in the pick's order (lib/usage/pick-accounts.js
 * accountProvider): `settings.json`'s `pick.accounts.<instance>.provider` (in `config.accounts`), else `provider` (an
 * account's driver, or a wake usage block's provider key), else null. A second account (`claude-work`) has no window
 * mapping of its own: it takes its provider's.
 */
function providerKind(instanceId, provider, config) {
  return normalizeProvider(config?.accounts?.[instanceId]?.provider) ?? normalizeProvider(provider);
}

/**
 * Whether multi-snapshot `<limit>:<id>` windows apply: an instance named for a provider whose windows take that form,
 * or any account of such a provider.
 */
export function prefixedWindows(instanceId, provider = null, config = null) {
  const inst = typeof instanceId === "string" ? instanceId.trim() : "";
  return Boolean(providerRow(inst)?.prefixedWindowIds || providerRow(providerKind(instanceId, provider, config))?.prefixedWindowIds);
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
 * provider, or the model family its row needs (Antigravity's), cannot be determined (caller keeps all windows).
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

  // An instance named for a provider maps as that provider, whatever its account says; else its provider kind.
  const row = providerRow(instLower) ?? providerRow(kind);
  return row ? row.windowsFor(mod) : null;
}

/**
 * Whether window id `id` matches expected id `expected` (exact match, or the multi-snapshot prefixed form
 * `<limit>:<expected>` when `allowPrefix` is true).
 */
export function windowIdMatches(id, expected, { allowPrefix = false } = {}) {
  if (typeof id !== "string" || typeof expected !== "string" || !expected) return false;
  return id === expected || (allowPrefix && id.endsWith(`:${expected}`));
}

/**
 * Filter `windows` to only those that apply to `(instanceId, model)`. When no model-to-window
 * mapping applies (unknown instance, or Antigravity with no model name), returns `windows` as-is.
 * A provider with `prefixedWindowIds` (lib/usage/providers.js) also matches the prefixed `<limit>:<id>` form.
 */
export function filterWindowsForModel(windows, { instanceId, model, config = null, provider = null } = {}) {
  const list = Array.isArray(windows) ? windows : [];
  const mapping = windowsForModel(instanceId, model, config, provider);
  if (!mapping) return list;
  const allowPrefix = prefixedWindows(instanceId, provider, config);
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
  const allowPrefix = prefixedWindows(instanceId, provider, config);
  if (mapping?.weeklyWindowId && windowIdMatches(w?.id, mapping.weeklyWindowId, { allowPrefix })) return "weekly";
  if (mapping?.sessionWindowId && windowIdMatches(w?.id, mapping.sessionWindowId, { allowPrefix })) return "session";
  if (typeof w?.kind === "string" && w.kind.trim().toLowerCase() === "weekly") return "weekly";
  if (typeof w?.id === "string" && WEEKLY_ID_RE.test(w.id)) return "weekly";
  return "session";
}
