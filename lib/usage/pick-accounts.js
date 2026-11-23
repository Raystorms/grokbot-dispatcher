import { round1 } from "./numbers.js";
import { windowRemainingPercent } from "./windows.js";

/**
 * The accounts a pick chooses among. A tier or role lists a candidate per provider (`claudeAgent`, `codex`,
 * `antigravity`, or any other T3 driver): each one stands for every account of that provider this machine has, so a
 * second account (two Claude sign-ins, say) is a candidate for that provider's models in every tier without being
 * listed there. Each account keeps its own usage windows, so each is paced on its own (lib/usage/pick.js).
 */

/** An account's provider kind: `settings.json`'s `pick.accounts.<id>.provider`, else its backend driver, else its id. */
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
 * account is here, or when no account of its provider is, so a backend that lists only its own account still gets
 * it as before), then on every other account of its provider, in the order usage lists them. A candidate listed by hand
 * for an account it already covers (the old way to add a second account) is kept once, where it first comes.
 * Returns `[{ index, candidate, provider, account }]` with `candidate.instance` set to the account's instance id.
 */
export function expandCandidates(candidates, accounts, accountsConfig = {}) {
  const byId = accountsById(accounts, accountsConfig);
  const seen = new Set();
  const out = [];
  const add = (candidate, provider, account) => {
    const key = `${candidate.instance}\u0000${candidate.model}\u0000${candidate.effort ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ index: out.length, candidate, provider, account });
  };
  for (const c of Array.isArray(candidates) ? candidates : []) {
    const provider = candidateProvider(c, byId, accountsConfig);
    const same = [...byId.values()].filter((v) => v.provider === provider);
    const own = byId.get(c.instance);
    if (own || same.length === 0) add(c, provider, own?.account ?? null);
    for (const v of same) {
      if (v.account.instanceId !== c.instance) add({ ...c, instance: v.account.instanceId }, provider, v.account);
    }
  }
  return out;
}

/** Whether `pick.blocked` (or config/pick.json's `blocked`) rules this model out on this account. */
export function isBlocked(blocked, { model, instance, provider }) {
  const m = typeof model === "string" ? model.toLowerCase() : "";
  return (Array.isArray(blocked) ? blocked : []).some(
    (b) =>
      b.model.toLowerCase() === m &&
      (!b.provider || b.provider.toLowerCase() === String(provider ?? "").toLowerCase()) &&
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
