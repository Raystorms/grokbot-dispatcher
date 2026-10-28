import { readFileSync, existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { cachesDir } from "../paths.js";

function remainingPercent(window) {
  const used = Math.max(0, Math.min(100, window.usedPercent ?? 0));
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
      usedPercent: w.usedPercent,
      remainingPercent: remainingPercent(w),
      resetsAt: w.resetsAt,
    })) ?? [];
  const minRemaining =
    windows.length > 0
      ? Math.min(...windows.map((w) => w.remainingPercent))
      : null;
  return {
    instanceId,
    driver: provider.driver,
    displayName: provider.displayName ?? null,
    email: provider.auth?.email ?? null,
    authStatus: provider.auth?.status ?? null,
    limitsAvailable: notice === null,
    limitsNotice: notice,
    windows,
    minRemainingPercent: minRemaining,
  };
}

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
