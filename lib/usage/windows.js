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

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

const GEMINI_MODEL_RE = /gemini/i;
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
 * falls back to the canonical provider/model family mapping. Returns `null` when the
 * instance or Antigravity model family cannot be determined (caller keeps all windows).
 */
export function windowsForModel(instanceId, model, config = null) {
  const inst = typeof instanceId === "string" ? instanceId.trim() : "";
  const instLower = inst.toLowerCase();
  const mod = typeof model === "string" ? model.trim() : "";
  const modLower = mod.toLowerCase();

  if (config && inst && mod) {
    const pools = [
      ...Object.values(config.difficulties ?? {}),
      ...Object.values(config.roles ?? {}),
    ];
    for (const list of pools) {
      if (!Array.isArray(list)) continue;
      for (const c of list) {
        if (c?.instance?.toLowerCase() === instLower && c?.model?.toLowerCase() === modLower) {
          const ids = [c.sessionWindowId, c.weeklyWindowId].filter(Boolean);
          if (ids.length) {
            return {
              sessionWindowId: c.sessionWindowId ?? null,
              weeklyWindowId: c.weeklyWindowId ?? null,
              windowIds: ids,
            };
          }
        }
      }
    }
  }

  if (instLower === "claudeagent" || instLower === "claude") {
    return { sessionWindowId: "five_hour", weeklyWindowId: "seven_day", windowIds: ["five_hour", "seven_day"] };
  }
  if (instLower === "codex") {
    return { sessionWindowId: "primary", weeklyWindowId: "secondary", windowIds: ["primary", "secondary"] };
  }
  if (instLower === "antigravity") {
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
export function filterWindowsForModel(windows, { instanceId, model, config = null } = {}) {
  const list = Array.isArray(windows) ? windows : [];
  const mapping = windowsForModel(instanceId, model, config);
  if (!mapping) return list;
  const allowPrefix = typeof instanceId === "string" && instanceId.trim().toLowerCase() === "codex";
  return list.filter((w) => w && mapping.windowIds.some((expected) => windowIdMatches(w.id, expected, { allowPrefix })));
}
