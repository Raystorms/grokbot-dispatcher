/**
 * The usage providers: one row per provider kind (a T3 driver), and the only place in lib/usage that names one. A row
 * is `{ id, aliases, windowsFor(model), prefixedWindowIds }`:
 * - `id`: the driver id (`claudeAgent`); a second account of the provider (`claude-work`) is mapped by it.
 * - `aliases`: other names for the kind, compared as the id (`claude`, the name `usage` and a wake's usage block give
 *   Claude accounts, a key lib/backend/t3/usage.js sets on its own).
 * - `windowsFor(model)`: `{ sessionWindowId, weeklyWindowId, windowIds }` for a model on this provider, or null when
 *   the model's family can't be told (the caller then keeps every window). Windows are matched by `id`, never label.
 * - `prefixedWindowIds`: whether its windows may also come as multi-snapshot `<limit>:<id>` (`x:primary`).
 *
 * A provider with no row still works everywhere: it is compared by its lowercased name and maps no windows of its own.
 */

const GEMINI_MODEL_RE = /gemini/i;
const THIRD_PARTY_MODEL_RE = /claude|sonnet|opus|haiku|gpt|\bo[1-9]\b/i;

const windowPair = (sessionWindowId, weeklyWindowId) => ({ sessionWindowId, weeklyWindowId, windowIds: [sessionWindowId, weeklyWindowId] });

export const PROVIDERS = Object.freeze([
  // Claude: `five_hour` (session), `seven_day` (weekly).
  { id: "claudeAgent", aliases: ["claude"], windowsFor: () => windowPair("five_hour", "seven_day"), prefixedWindowIds: false },
  // Codex: `primary` (session), `secondary` (weekly), or `<limit>:primary` / `<limit>:secondary` per snapshot.
  { id: "codex", aliases: [], windowsFor: () => windowPair("primary", "secondary"), prefixedWindowIds: true },
  // Antigravity: Gemini models on `gemini-5h` / `gemini-weekly`, Claude and GPT models on `3p-5h` / `3p-weekly`.
  {
    id: "antigravity",
    aliases: [],
    windowsFor: (model) => {
      if (!model) return null;
      if (GEMINI_MODEL_RE.test(model)) return windowPair("gemini-5h", "gemini-weekly");
      if (THIRD_PARTY_MODEL_RE.test(model)) return windowPair("3p-5h", "3p-weekly");
      return null;
    },
    prefixedWindowIds: false,
  },
].map((row) => Object.freeze({ ...row, aliases: Object.freeze(row.aliases) })));

/** Every name of every row, lowercased, to its row's key (its id, lowercased). */
const KEYS = new Map(PROVIDERS.flatMap((p) => [p.id, ...p.aliases].map((name) => [name.toLowerCase(), p.id.toLowerCase()])));
const BY_KEY = new Map(PROVIDERS.map((p) => [p.id.toLowerCase(), p]));

/**
 * A provider kind as one comparable key: lowercased, an alias (`claude`, the usage block's name) taken as its row's
 * id (`claudeagent`), an unknown one as it is. The pick (grouping accounts, the blocked list) and the window mapping
 * compare providers only through this.
 */
export function normalizeProvider(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const lower = raw.trim().toLowerCase();
  return KEYS.get(lower) ?? lower;
}

/** The row for a provider name (its id or an alias, any case), or null for one with no row. */
export function providerRow(name) {
  const key = normalizeProvider(name);
  return key ? (BY_KEY.get(key) ?? null) : null;
}
