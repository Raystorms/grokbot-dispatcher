import { readFileSync, existsSync, readdirSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { cachesDir } from "../../paths.js";

/**
 * Usage left per provider instance, from the provider caches T3 keeps (~/.t3/caches/<instanceId>.json):
 * the `usage` command's output (readUsageFromCaches) and the accounts the wake's `usage` block is built
 * from (readUsageAccounts, for lib/wake/usage.js's reader).
 */

function remainingPercent(window) {
  if (!Number.isFinite(window?.usedPercent)) return null;
  const used = Math.max(0, Math.min(100, window.usedPercent));
  return Math.round(100 - used);
}

function limitsNotice(limits) {
  if (!limits) return "missing";
  if (limits.unavailable?.reason === "unsupported") return "unsupported";
  if (limits.unavailable?.reason === "probeFailed") return "probeFailed";
  if (!limits.windows || limits.windows.length === 0) return "empty";
  return null;
}

export function summarizeProvider(provider, instanceId) {
  const limits = provider.usageLimits;
  const notice = limitsNotice(limits);
  const windows =
    limits?.windows?.map((w) => ({
      id: w.id,
      label: w.label,
      kind: w.kind,
      usedPercent: Number.isFinite(w.usedPercent) ? w.usedPercent : null,
      remainingPercent: remainingPercent(w),
      resetsAt: w.resetsAt,
    })) ?? [];
  const remaining = windows.map((w) => w.remainingPercent).filter((n) => Number.isFinite(n));
  const minRemaining = remaining.length > 0 ? Math.min(...remaining) : null;
  const models = modelGroups(provider.models);
  return {
    instanceId,
    driver: provider.driver,
    displayName: provider.displayName ?? null,
    email: provider.auth?.email ?? null,
    authStatus: provider.auth?.status ?? null,
    // Only when T3 can't run this instance on this machine (every pick then skips it: lib/usage/pick-evaluate.js).
    ...(provider.enabled === false ? { enabled: false } : {}),
    ...(provider.installed === false ? { installed: false } : {}),
    limitsAvailable: notice === null,
    limitsNotice: notice,
    windows,
    minRemainingPercent: minRemaining,
    // The models this instance offers, when T3 lists them: one group of ids per model (its id, slug and aliases,
    // lowercased). A pick copies a tier's candidate onto a second account of a provider only when it offers that model,
    // and blocks a model by any of its ids (lib/usage/pick-accounts.js).
    ...(models.length ? { models } : {}),
  };
}

/** A T3 provider's `models` as groups of ids, one per model: its id, slug and aliases, lowercased, once each. */
function modelGroups(models) {
  const groups = [];
  for (const m of Array.isArray(models) ? models : []) {
    const ids = new Set();
    for (const id of [m?.id, m?.slug, ...(Array.isArray(m?.aliases) ? m.aliases : [])]) {
      if (typeof id === "string" && id.trim()) ids.add(id.trim().toLowerCase());
    }
    if (ids.size) groups.push([...ids]);
  }
  return groups;
}

/** The wake's provider key by T3 driver; any other driver that reports limits is keyed by its driver id. */
const PROVIDER_KEYS = { claudeAgent: "claude", codex: "codex" };

/** A T3 driver's provider key (`claudeAgent` -> `claude`), or null when it has none. */
export const providerKey = (driver) => (typeof driver === "string" ? (PROVIDER_KEYS[driver] ?? driver) : null);
const CACHE_FILE_MAX_BYTES = 4_000_000;

function isoUtc(v) {
  if (v == null || v === "") return null;
  const t = typeof v === "number" ? v : Date.parse(String(v));
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

/** One cache file as an account of the wake's usage block (lib/wake/usage.js buildUsageBlock). */
export function usageAccount(provider, instanceId) {
  const driver = provider?.driver;
  return {
    ...summarizeProvider(provider, instanceId),
    provider: providerKey(driver),
    checkedAt: isoUtc(provider?.usageLimits?.checkedAt),
  };
}

/** Every provider cache as a wake usage account, read asynchronously. Rejects only when the folder can't be listed. */
export async function readUsageAccounts(deps = {}) {
  const dir = deps.cachesDir ?? cachesDir();
  const list = deps.readdir ?? readdir;
  const read = deps.readFile ?? readFile;
  let names;
  try {
    names = await list(dir);
  } catch (e) {
    if (e?.code === "ENOENT") return [];
    throw e;
  }
  const files = names.filter((n) => typeof n === "string" && n.endsWith(".json")).sort();
  const accounts = await Promise.all(
    files.map(async (name) => {
      try {
        const text = await read(path.join(dir, name), "utf8");
        if (text.length > CACHE_FILE_MAX_BYTES) return null;
        const provider = JSON.parse(text);
        if (!provider || typeof provider !== "object") return null;
        if (!provider.usageLimits && provider.enabled === false) return null;
        return usageAccount(provider, name.slice(0, -".json".length));
      } catch {
        return null;
      }
    }),
  );
  return accounts.filter(Boolean);
}

/** The `usage` command's output: every provider cache, and the Codex account with the most left. */
export function readUsageFromCaches(deps = {}) {
  const dir = deps.cachesDir ?? cachesDir();
  const readFile = deps.readFileSync ?? readFileSync;
  const list = deps.readdirSync ?? readdirSync;
  if (!existsSync(dir)) {
    return { accounts: [], bestCodex: null };
  }
  const accounts = [];
  for (const name of list(dir)) {
    if (!name.endsWith(".json")) continue;
    const instanceId = name.replace(/\.json$/, "");
    let provider;
    try {
      provider = JSON.parse(readFile(path.join(dir, name), "utf8"));
    } catch {
      continue;
    }
    if (!provider?.usageLimits && provider?.enabled === false) continue;
    accounts.push(summarizeProvider(provider, instanceId));
  }

  const codexAccounts = accounts.filter((a) => a.driver === "codex" && a.limitsAvailable);
  let bestCodex = null;
  for (const account of codexAccounts) {
    const score = account.minRemainingPercent ?? -1;
    if (!bestCodex || score > (bestCodex.minRemainingPercent ?? -1)) {
      bestCodex = {
        instanceId: account.instanceId,
        email: account.email,
        minRemainingPercent: account.minRemainingPercent,
      };
    }
  }

  return { accounts, bestCodex };
}
