import { DEFAULT_WEEKLY_WINDOW_MS } from "./pick-config.js";
import { clamp, fmtPct, parseResetMs, round1 } from "./numbers.js";
import { prefixedWindows, windowIdMatches, windowRemainingPercent } from "./windows.js";
import { isBlocked, offersModel } from "./pick-accounts.js";

/**
 * One (account, model) of a pick, judged on its own: ruled out (blocked, left out in settings, not usable on this
 * machine), short of usage data, under the 5-hour floor, or eligible with its weekly pace. Pure: lib/usage/pick.js
 * ranks what this returns.
 */

const UNAUTHENTICATED_STATUSES = new Set(["unauthenticated", "expired", "logged_out", "logged-out", "error", "revoked"]);

const authStatusOf = (account) => (typeof account?.authStatus === "string" ? account.authStatus.trim().toLowerCase() : "");

function isUnauthenticated(account) {
  return UNAUTHENTICATED_STATUSES.has(authStatusOf(account));
}

/**
 * Why an account can't run on this machine, or null when it can: the backend knows no such account here (T3: no
 * provider cache), it won't start a thread on it in the target project (`disabledReason`, set by resolveAutoPick from
 * the backend's `instances.disabled`), or it is disabled, not installed, or signed out. Every pick (a role pick, a launch's reviewer, a
 * difficulty pick) takes only accounts that can. `accountsComplete`: the accounts list every instance this machine
 * has (T3's provider caches). A backend that reads only its own account (codex) says nothing about the others, so one
 * missing there is not taken as missing here.
 */
function machineUnusableReason(account, { accountsComplete = true } = {}) {
  if (!account) return accountsComplete ? "not set up on this machine" : null;
  if (account.disabledReason) return account.disabledReason;
  if (account.enabled === false) return "disabled on this machine";
  if (account.installed === false) return "not installed on this machine";
  if (isUnauthenticated(account)) return `signed out on this machine (${account.authStatus})`;
  return null;
}

/**
 * Weekly pace for one window:
 *   expectedLeft = 100 * (timeUntilReset / windowLength)
 *   slack = actualLeft - expectedLeft
 * Positive slack means quota will go unused before reset; negative means burning ahead of pace.
 */
export function computeWeeklyPace(window, { nowMs = Date.now(), windowMs = DEFAULT_WEEKLY_WINDOW_MS } = {}) {
  const actualLeft = windowRemainingPercent(window);
  if (actualLeft === null) return null;
  const resetsAtMs = parseResetMs(window.resetsAt);
  if (resetsAtMs === null) {
    const rawSlack = actualLeft - 100;
    return { weeklyLeft: round1(actualLeft), expectedLeft: null, slack: round1(rawSlack), rawSlack, resetsAt: null, resetMissing: true, expired: false };
  }
  if (resetsAtMs < nowMs) {
    return { weeklyLeft: 100, expectedLeft: 100, slack: 0, rawSlack: 0, resetsAt: new Date(resetsAtMs).toISOString(), resetMissing: false, expired: true };
  }
  const remainingMs = clamp(resetsAtMs - nowMs, 0, windowMs);
  const rawExpected = (100 * remainingMs) / windowMs;
  const rawSlack = actualLeft - rawExpected;
  return {
    weeklyLeft: round1(actualLeft),
    expectedLeft: round1(rawExpected),
    slack: round1(rawSlack),
    rawSlack,
    resetsAt: new Date(resetsAtMs).toISOString(),
    resetMissing: false,
    expired: false,
  };
}

/**
 * Why a pick can't use an account, or null: left out in `settings.json` (`pick.accounts.<id>.enabled: false`), else
 * machineUnusableReason. One rule for judging a candidate and for `pick --explain`'s accounts.
 */
export function accountUnusableReason(account, instanceId, { accountsConfig = {}, accountsComplete = true } = {}) {
  if (accountsConfig?.[instanceId]?.enabled === false) return "left out in settings (pick.accounts)";
  return machineUnusableReason(account, { accountsComplete });
}

/** All windows matching `expectedId` exactly, or `<limit>:<expectedId>` for providers with `prefixedWindowIds`. */
function matchingWindows(windows, expectedId, provider) {
  if (!expectedId || !Array.isArray(windows)) return [];
  const exact = windows.filter((w) => w?.id === expectedId);
  if (exact.length) return exact;
  if (!prefixedWindows(null, provider)) return [];
  return windows.filter((w) => windowIdMatches(w?.id, expectedId, { allowPrefix: true }));
}

/** Remaining percent after applying reset semantics (expired = 100%, unreadable = null). */
function effectiveRemaining(w, nowMs, { requireReadable = false } = {}) {
  const rem = windowRemainingPercent(w);
  if (requireReadable && rem === null) return null;
  const resetMs = parseResetMs(w?.resetsAt);
  if (resetMs !== null && resetMs < nowMs) return 100;
  return rem;
}

/**
 * The window with the lowest effective remaining percent (accounting for expired resets). When `failOnUnreadable` is
 * true, any non-expired unreadable window is returned first so callers never skip a broken session window.
 */
function tightestWindow(windows, nowMs, { failOnUnreadable = false, requireReadable = false } = {}) {
  if (!windows.length) return null;
  const opts = { requireReadable };
  if (failOnUnreadable) {
    const unreadable = windows.find((w) => effectiveRemaining(w, nowMs, opts) === null);
    if (unreadable) return unreadable;
  }
  return windows.reduce((tightest, w) => {
    const a = effectiveRemaining(tightest, nowMs, opts);
    const b = effectiveRemaining(w, nowMs, opts);
    if (b === null) return tightest;
    if (a === null || b < a) return w;
    return tightest;
  });
}

/** Why an entry is out before its usage is read, or null. */
function ruledOut(entry, { blocked, accountsConfig, accountsComplete, roleKey }) {
  const { candidate, provider, account } = entry;
  if (isBlocked(blocked, { model: candidate.model, instance: candidate.instance, provider, accounts: [account, entry.source] })) return "blocked (pick.blocked)";
  // A copy onto another account of the provider: not when its model list lacks a model the source's list has (both
  // lists resolve the name the same way, so the account doesn't offer it; a name neither list knows is taken as offered).
  if (entry.source !== undefined && offersModel(entry.source, candidate.model) === true && offersModel(account, candidate.model) === false) {
    return "model not offered on this account";
  }
  const why = accountUnusableReason(account, candidate.instance, { accountsConfig, accountsComplete });
  // A failed auth probe (`error`) is no sign-out: a pick other than a review keeps the account as a last resort, as before.
  if (roleKey !== "review" && authStatusOf(account) === "error" && why?.startsWith("signed out")) return null;
  return why;
}

const isWeeklyKind = (w) => typeof w?.kind === "string" && w.kind.trim().toLowerCase() === "weekly";

/**
 * Find the candidate's weekly and session windows, classifying matches by kind before picking the tightest slot. An
 * account with a weekly window in the session slot (such as Codex Pro, which puts its weekly window in `primary` with
 * `kind: "weekly"` and has no `secondary`) uses that window for weekly pacing and does not apply the session floor to
 * it; a real session window in another prefixed bucket still enforces the session floor.
 */
function resolveCandidateWindows(candidate, account, provider, nowMs) {
  const weeklyMatches = matchingWindows(account.windows, candidate.weeklyWindowId, provider);
  const sessionMatches = matchingWindows(account.windows, candidate.sessionWindowId, provider);
  const weeklyInSessionSlot = sessionMatches.filter(isWeeklyKind);
  const nonWeeklyInSessionSlot = sessionMatches.filter((w) => !isWeeklyKind(w));
  const weeklyWindow = tightestWindow([...weeklyMatches, ...weeklyInSessionSlot], nowMs, { requireReadable: true });
  const weeklyWindowId =
    weeklyWindow && !weeklyMatches.includes(weeklyWindow) ? candidate.sessionWindowId : (candidate.weeklyWindowId ?? null);
  const sessionWindow = tightestWindow(nonWeeklyInSessionSlot, nowMs, { failOnUnreadable: true });
  return { weeklyWindow, weeklyWindowId, sessionWindow };
}

/** The session (5-hour) window's state: `{ noLimits }`, or `{ sessionLeft, sessionExpired, sessionWindow, resetMs }`. */
function sessionState(candidate, sessionWindow, nowMs) {
  if (!sessionWindow) return { sessionLeft: null, sessionExpired: false, sessionWindow: null, resetMs: null };
  const resetMs = parseResetMs(sessionWindow.resetsAt);
  if (resetMs !== null && resetMs < nowMs) return { sessionLeft: 100, sessionExpired: true, sessionWindow, resetMs };
  const rem = windowRemainingPercent(sessionWindow);
  if (rem === null) return { noLimits: `invalid session window "${candidate.sessionWindowId}"` };
  return { sessionLeft: round1(rem), rawLeft: rem, sessionExpired: false, sessionWindow, resetMs };
}

/**
 * Judge one entry (`{ index, candidate, provider, account }` from expandCandidates). Returns the entry with `status`:
 * `dropped` (with `reason`), `noLimits` (with `reason`: kept as a last-resort fallback), `belowFloor` or `eligible`
 * (with `pace`, `weeklyWindowId`, `sessionLeft`, `sessionExpired`, `workingThreads`), and for `belowFloor` the window
 * it is under.
 */
export function evaluateCandidate(entry, { floor, nowMs, blocked, accountsConfig, accountsComplete, loadOf, roleKey = null }) {
  const { candidate, provider, account } = entry;
  const out = ruledOut(entry, { blocked, accountsConfig, accountsComplete, roleKey });
  if (out) return { ...entry, status: "dropped", reason: out };
  const workingThreads = loadOf(candidate.instance);
  const noLimits = (reason) => ({ ...entry, status: "noLimits", reason, workingThreads });
  if (!account) return noLimits("no account data");
  if (authStatusOf(account) === "error") return noLimits("auth check failed (error)");
  if (!account.limitsAvailable || !Array.isArray(account.windows)) {
    return noLimits(`no limits data${account.limitsNotice ? ` (${account.limitsNotice})` : ""}`);
  }
  const { weeklyWindow, weeklyWindowId, sessionWindow } = resolveCandidateWindows(candidate, account, provider, nowMs);
  if (!weeklyWindow) {
    return noLimits(weeklyWindowId ? `missing weekly window "${weeklyWindowId}"` : "no weekly window configured");
  }
  const pace = computeWeeklyPace(weeklyWindow, { nowMs, windowMs: candidate.weeklyWindowMs ?? DEFAULT_WEEKLY_WINDOW_MS });
  if (!pace) return noLimits(`invalid weekly window "${weeklyWindowId}"`);
  const session = sessionState(candidate, sessionWindow, nowMs);
  if (session.noLimits) return noLimits(session.noLimits);
  const base = { ...entry, pace, weeklyWindowId, sessionLeft: session.sessionLeft, sessionExpired: session.sessionExpired, workingThreads };
  if (session.sessionWindow && !session.sessionExpired && session.rawLeft < floor) {
    const { resetMs } = session;
    return {
      ...base,
      status: "belowFloor",
      reason: `session ${fmtPct(session.sessionLeft)} below ${fmtPct(floor)} floor`,
      windowId: candidate.sessionWindowId,
      label: typeof sessionWindow.label === "string" ? sessionWindow.label : null,
      resetsAt: resetMs !== null ? new Date(resetMs).toISOString() : null,
    };
  }
  return { ...base, status: "eligible" };
}
