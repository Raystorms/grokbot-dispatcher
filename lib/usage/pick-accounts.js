import { round1 } from "./numbers.js";
import { normalizeProvider } from "./providers.js";
import { windowRemainingPercent } from "./windows.js";

/**
 * The accounts a pick chooses among. A tier or role lists a candidate per provider (`claudeAgent`, `codex`,
 * `antigravity`, or any other T3 driver): each one stands for every account of that provider this machine has, so a
 * second account (two Claude sign-ins, say) is a candidate for that provider's models in every tier without being
 * listed there. Each account keeps its own usage windows, so each is paced on its own (lib/usage/pick.js).
 */

/**
 * An account's provider kind: `settings.json`'s `pick.accounts.<id>.provider`, else its backend driver, else its id.
 * Returned as written (for `--explain`); compare two with normalizeProvider (lib/usage/providers.js).
 */
export function accountProvider(account, accountsConfig = {}) {
  const id = account?.instanceId;
  const configured = typeof id === "string" && Object.hasOwn(accountsConfig, id) ? accountsConfig[id].provider : null;
  if (configured) return configured;
  if (typeof account?.driver === "string" && account.driver) return account.driver;
  return typeof id === "string" ? id : null;
}

/** The usable accounts by instance id, first one kept, each with its provider. */
function accountsById(accounts, accountsConfig) {
  const byId = new Map();
  for (const a of Array.isArray(accounts) ? accounts : []) {
    if (a && typeof a.instanceId === "string" && a.instanceId && !byId.has(a.instanceId)) {
      byId.set(a.instanceId, { account: a, provider: accountProvider(a, accountsConfig) });
    }
  }
  return byId;
}

/** A candidate's provider: its own `provider`, else that of the account its instance names, else its instance id. */
function candidateProvider(candidate, byId, accountsConfig) {
  if (candidate.provider) return candidate.provider;
  const known = byId.get(candidate.instance);
  if (known) return known.provider;
  return Object.hasOwn(accountsConfig, candidate.instance) ? (accountsConfig[candidate.instance].provider ?? candidate.instance) : candidate.instance;
}

/**
 * Every (account, model) a tier or role can run here: each candidate on the account its instance names (when that
 * account is here, when no account of its provider is, so a backend that lists only its own account still gets it as
 * before, or when `keepInstance` names it), then copied onto every other account of its provider, in the order usage
 * lists them. A list that names two or more accounts of one provider (the old way to add a second account, by hand) is
 * taken as written for that provider: its entries are not copied, each keeps its own windows and review method.
 * Returns `[{ index, candidate, provider, account, source }]` with `candidate.instance` set to the account's instance
 * id, and on a copy `source`, the account of the entry it was copied from (null when that one isn't here).
 */
export function expandCandidates(candidates, accounts, accountsConfig = {}, { keepInstance = null } = {}) {
  const byId = accountsById(accounts, accountsConfig);
  const list = (Array.isArray(candidates) ? candidates : []).map((c) => ({ c, provider: candidateProvider(c, byId, accountsConfig) }));
  const named = new Map();
  for (const { c, provider } of list) {
    const key = normalizeProvider(provider);
    named.set(key, new Set([...(named.get(key) ?? []), c.instance]));
  }
  const out = [];
  const add = (fields) => out.push({ index: out.length, ...fields });
  for (const { c, provider } of list) {
    const key = normalizeProvider(provider);
    const same = [...byId.values()].filter((v) => normalizeProvider(v.provider) === key);
    const own = byId.get(c.instance);
    if (own || same.length === 0 || c.instance === keepInstance) add({ candidate: c, provider, account: own?.account ?? null });
    if (named.get(key).size > 1) continue;
    for (const v of same) {
      if (v.account.instanceId !== c.instance) add({ candidate: { ...c, instance: v.account.instanceId }, provider, account: v.account, source: own?.account ?? null });
    }
  }
  return out;
}

/** The ids an account knows a model by (its slug and aliases, from the model groups its usage carries), or null. */
function modelNames(account, model) {
  const m = typeof model === "string" ? model.trim().toLowerCase() : "";
  const groups = Array.isArray(account?.models) ? account.models : [];
  return groups.find((g) => Array.isArray(g) && g.includes(m)) ?? null;
}

/**
 * Whether an account offers a model, by the model list its usage carries (T3: each model's id, slug and aliases): null
 * when it carries none (unknown, so taken as offered).
 */
export function offersModel(account, model) {
  if (!Array.isArray(account?.models) || !account.models.length || typeof model !== "string") return null;
  return modelNames(account, model) !== null;
}

/**
 * Whether `pick.blocked` (or config/pick.json's `blocked`) rules this model out on this account. A blocked id matches
 * the model as the tier writes it, or any other id the account (or, for a copy, the account it was copied from) knows
 * the same model by (its id, slug or an alias).
 */
export function isBlocked(blocked, { model, instance, provider, accounts = [] }) {
  const m = typeof model === "string" ? model.toLowerCase() : "";
  const names = [m, ...accounts.flatMap((a) => modelNames(a, m) ?? [])];
  return (Array.isArray(blocked) ? blocked : []).some(
    (b) =>
      names.includes(b.model.toLowerCase()) &&
      (!b.provider || normalizeProvider(b.provider) === normalizeProvider(provider)) &&
      (!b.instance || b.instance.toLowerCase() === String(instance ?? "").toLowerCase()),
  );
}

/**
 * `pick --explain`'s `accounts`: each account usage lists on this machine, with its provider, whether a pick can use
 * it (and why not), its running threads and the percent left on each window. Nothing secret: no email or name.
 */
export function explainAccounts(accounts, { accountsConfig = {}, unusableReason, loadOf }) {
  return [...accountsById(accounts, accountsConfig).values()].map(({ account, provider }) => {
    const why = unusableReason(account);
    const load = loadOf(account.instanceId);
    return {
      instance: account.instanceId,
      provider,
      usable: !why,
      ...(why ? { reason: why } : {}),
      ...(typeof load === "number" ? { workingThreads: load } : {}),
      windows: (Array.isArray(account.windows) ? account.windows : []).map((w) => {
        const left = windowRemainingPercent(w);
        return {
          id: w?.id ?? null,
          ...(typeof w?.kind === "string" ? { kind: w.kind } : {}),
          left: left === null ? null : round1(left),
          resetsAt: w?.resetsAt ?? null,
        };
      }),
    };
  });
}
