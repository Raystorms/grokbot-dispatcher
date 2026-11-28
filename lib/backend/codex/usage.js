/**
 * Usage left on the Codex account, from the daemon's `account/rateLimits/read`: the `usage` command's output
 * (usageOutput) and the account the wake's `usage` block is built from (usageAccounts, for lib/wake/usage.js).
 * One account, listed as instance `codex` under provider `codex`; each bucket's windows (`primary`, `secondary`)
 * become windows, labelled by their length.
 */
import { isoFromSec } from "./helpers.js";

export const INSTANCE_ID = "codex";
/** Limits the watcher's daemon connection was told within this long serve a wake without asking again. */
export const PUSHED_LIMITS_MAX_AGE_MS = 10 * 60_000;

/**
 * The limits last read or pushed (`account/rateLimits/updated`, which the daemon sends its clients after each turn)
 * in this process, as an `account/rateLimits/read` answer, and when: the wake reads these with no I/O.
 */
let latest = null;

/** Keep a full `account/rateLimits/read` answer. */
export function noteRateLimitsRead(answer, nowMs = Date.now()) {
  if (answer && typeof answer === "object") latest = { answer, atMs: nowMs };
}

/** Keep one pushed bucket (`account/rateLimits/updated`'s `rateLimits`) over what was kept. */
export function noteRateLimitsPushed(snapshot, nowMs = Date.now()) {
  if (!snapshot || typeof snapshot !== "object") return;
  const prev = latest?.answer ?? {};
  const byId = { ...(prev.rateLimitsByLimitId ?? {}) };
  if (typeof snapshot.limitId === "string" && snapshot.limitId) byId[snapshot.limitId] = snapshot;
  const main = !snapshot.limitId || snapshot.limitId === INSTANCE_ID || !prev.rateLimits;
  latest = { answer: { ...prev, rateLimits: main ? snapshot : prev.rateLimits, rateLimitsByLimitId: byId }, atMs: nowMs };
}

/** The kept answer if it is at most `maxAgeMs` old, with when it was taken; else null. */
export function keptRateLimits(maxAgeMs = PUSHED_LIMITS_MAX_AGE_MS, nowMs = Date.now()) {
  return latest && nowMs - latest.atMs <= maxAgeMs ? { answer: latest.answer, checkedAt: new Date(latest.atMs).toISOString() } : null;
}

/** A window's length as a label: `5h`, `7d`, `90m`. */
export function windowLabel(mins) {
  if (!Number.isFinite(mins) || mins <= 0) return null;
  if (mins % 1440 === 0) return `${mins / 1440}d`;
  if (mins % 60 === 0) return `${mins / 60}h`;
  return `${mins}m`;
}

/** The windows of one rate-limit snapshot (`RateLimitSnapshot`), prefixed with its limit id when there are several. */
function snapshotWindows(snapshot, prefix) {
  const out = [];
  for (const slot of ["primary", "secondary"]) {
    const w = snapshot?.[slot];
    if (!w || typeof w !== "object") continue;
    const used = Number.isFinite(w.usedPercent) ? Math.max(0, Math.min(100, w.usedPercent)) : null;
    const isWeekly = slot === "secondary" || (Number.isFinite(w.windowDurationMins) && w.windowDurationMins >= 7 * 1440);
    out.push({
      id: prefix ? `${prefix}:${slot}` : slot,
      label: windowLabel(w.windowDurationMins) ?? slot,
      kind: isWeekly ? "weekly" : "session",
      usedPercent: used,
      remainingPercent: used === null ? null : Math.round(100 - used),
      resetsAt: isoFromSec(w.resetsAt),
    });
  }
  return out;
}

/** The account as the `usage` command and the wake see it, from an `account/rateLimits/read` answer. */
export function usageSummary(answer, { checkedAt } = {}) {
  const byId = answer?.rateLimitsByLimitId && typeof answer.rateLimitsByLimitId === "object" ? Object.entries(answer.rateLimitsByLimitId).filter(([, s]) => s) : [];
  const windows =
    byId.length > 1
      ? byId.flatMap(([id, s]) => snapshotWindows(s, id))
      : snapshotWindows(byId[0]?.[1] ?? answer?.rateLimits, null);
  const remaining = windows.map((w) => w.remainingPercent).filter(Number.isFinite);
  const plan = (byId[0]?.[1] ?? answer?.rateLimits)?.planType ?? null;
  return {
    instanceId: INSTANCE_ID,
    driver: "codex",
    displayName: plan ? `Codex (${plan})` : "Codex",
    email: null,
    authStatus: null,
    limitsAvailable: windows.length > 0,
    limitsNotice: windows.length > 0 ? null : "empty",
    windows,
    minRemainingPercent: remaining.length ? Math.min(...remaining) : null,
    checkedAt: checkedAt ?? new Date().toISOString(),
  };
}

/** The `usage` command's output. */
export function usageOutput(answer) {
  const account = usageSummary(answer);
  return {
    accounts: [account],
    bestCodex: account.limitsAvailable ? { instanceId: account.instanceId, email: null, minRemainingPercent: account.minRemainingPercent } : null,
  };
}

/** The accounts for the wake's usage block (lib/wake/usage.js). */
export function usageAccounts(answer, { checkedAt } = {}) {
  return [{ ...usageSummary(answer, { checkedAt }), provider: "codex" }];
}
