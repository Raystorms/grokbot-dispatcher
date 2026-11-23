import { withTimeout } from "../timeouts.js";
import {
  DEFAULT_WEEKLY_WINDOW_MS,
  WORKING_THREADS_TIMEOUT_MS,
  WORKING_THREAD_STATUSES,
  validatePickFlags,
} from "./pick-config.js";
import { windowIdMatches, windowRemainingPercent } from "./windows.js";

/**
 * Over 400 lines: one cohesive selection module (weekly pace math, active-thread load counting,
 * session-floor filtering, slack/load ranking, fallback selection and reason formatting) for
 * `pick` and `launch --model auto --difficulty <1-5>`. Configurable defaults live in
 * `config/pick.json` and override parsing lives in `pick-config.js`.
 */

const TIE_EPSILON = 1e-9;

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const round1 = (n) => Math.round(n * 10) / 10 || 0;
const fmtPct = (n) => (Number.isInteger(n) ? `${n}%` : `${n.toFixed(1)}%`);
const fmtSignedPct = (n) => `${n > 0 ? "+" : ""}${fmtPct(n)}`;

const UNAUTHENTICATED_STATUSES = new Set(["unauthenticated", "expired", "logged_out", "logged-out", "error", "revoked"]);

function parseResetMs(value) {
  if (value == null || value === "") return null;
  const ms = typeof value === "number" ? value : Date.parse(String(value));
  return Number.isFinite(ms) ? ms : null;
}

function findCandidateWindow(windows, expectedId, instance) {
  if (!expectedId || !Array.isArray(windows)) return null;
  const exact = windows.find((w) => w?.id === expectedId);
  if (exact) return exact;
  const allowPrefix = typeof instance === "string" && instance.trim().toLowerCase() === "codex";
  if (!allowPrefix) return null;
  const prefixed = windows.filter((w) => windowIdMatches(w?.id, expectedId, { allowPrefix: true }));
  if (!prefixed.length) return null;
  return prefixed.reduce((tightest, w) => {
    const a = windowRemainingPercent(tightest);
    const b = windowRemainingPercent(w);
    if (b === null) return tightest;
    if (a === null || b < a) return w;
    return tightest;
  });
}

function isUnauthenticated(account) {
  if (!account || typeof account.authStatus !== "string") return false;
  return UNAUTHENTICATED_STATUSES.has(account.authStatus.trim().toLowerCase());
}

/**
 * Why an instance can't run on this machine, or null when it can: the backend knows no such account here (T3: no
 * provider cache), or it is disabled, not installed, or signed out. A role pick (`pick --role review`, a launch's
 * reviewer) only takes instances that can; a difficulty pick keeps its fallbacks as before. `accountsComplete`: the
 * accounts list every instance this machine has (T3's provider caches). A backend that reads only its own account
 * (codex) says nothing about the others, so one missing there is not taken as missing here.
 */
export function machineUnusableReason(account, { accountsComplete = true } = {}) {
  if (!account) return accountsComplete ? "not set up on this machine" : null;
  if (account.enabled === false) return "disabled on this machine";
  if (account.installed === false) return "not installed on this machine";
  if (isUnauthenticated(account)) return `signed out on this machine (${account.authStatus})`;
  return null;
}

/** The reviewer when no review candidate can run here: the thread reviews its own work with Claude's /code-review. */
export const SELF_REVIEW_METHOD = "/code-review";

/**
 * How to run a review with what a role pick chose (`reviewWith`): on that instance, model and effort with its review
 * method, in the thread itself when it runs there, else as a task delegated to it; with nothing picked, the thread's
 * own review (/code-review in Claude Code, else an explicit review prompt).
 */
export function reviewWithFor(candidate) {
  if (!candidate?.instance) {
    return "Review the PR's diff in this thread: run /code-review if this is Claude Code, else review it yourself with an explicit review prompt (correctness, tests, edge cases).";
  }
  const who = `instance ${candidate.instance}, model ${candidate.model}${candidate.effort ? `, effort ${candidate.effort}` : ""}`;
  const how = candidate.reviewMethod ? `with ${candidate.reviewMethod}` : "with an explicit review prompt";
  return `Review the PR on ${who}, ${how}: in this thread if it runs on that instance and model, else as a task delegated to it (on T3: delegate_task with that instance, model and effort).`;
}

/** Count threads currently working (`running`, `starting`, `queued`) per provider instance, across all bots. */
export function countWorkingThreads(threads) {
  const counts = {};
  for (const t of Array.isArray(threads) ? threads : []) {
    if (!t || typeof t.instanceId !== "string" || !t.instanceId) continue;
    if (!WORKING_THREAD_STATUSES.has(t.status)) continue;
    counts[t.instanceId] = (counts[t.instanceId] ?? 0) + 1;
  }
  return counts;
}

/**
 * Read active (`running`, `starting`, `queued`) thread counts per provider instance across all bots,
 * via the backend's `threads.list()`. Returns `null` if the backend cannot list threads or the read
 * fails/times out, so `pick` still succeeds from usage limits alone.
 */
export async function readWorkingThreads(worker, { timeoutMs = WORKING_THREADS_TIMEOUT_MS } = {}) {
  if (!worker?.supports?.("threads")) return null;
  try {
    const threads = await withTimeout(Promise.resolve().then(() => worker.threads.list()), timeoutMs, "threads.list timed out");
    return Array.isArray(threads) ? countWorkingThreads(threads) : null;
  } catch {
    return null;
  }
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
    return {
      weeklyLeft: round1(actualLeft),
      expectedLeft: null,
      slack: round1(rawSlack),
      rawSlack,
      resetsAt: null,
      resetMissing: true,
      expired: false,
    };
  }
  if (resetsAtMs < nowMs) {
    return {
      weeklyLeft: 100,
      expectedLeft: 100,
      slack: 0,
      rawSlack: 0,
      resetsAt: new Date(resetsAtMs).toISOString(),
      resetMissing: false,
      expired: true,
    };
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

function candidateLabel(c) {
  return `${c.instance}/${c.model}${c.effort ? ` (${c.effort})` : ""}`;
}

function summarizeCandidate(entry) {
  const { candidate, pace, sessionLeft, workingThreads } = entry;
  return {
    instance: candidate.instance,
    model: candidate.model,
    ...(candidate.effort ? { effort: candidate.effort } : {}),
    ...(candidate.reviewMethod ? { reviewMethod: candidate.reviewMethod } : {}),
    ...(pace ? { slack: pace.slack, weeklyLeft: pace.weeklyLeft, expectedLeft: pace.expectedLeft } : {}),
    ...(sessionLeft !== undefined ? { sessionLeft } : {}),
    ...(typeof workingThreads === "number" ? { workingThreads } : {}),
  };
}

function formatWinReason(winner, runnerUp, { floor, tieWindowPercent, loadTieBreakOver, forced = false }) {
  const label = candidateLabel(winner.candidate);
  const { pace, sessionLeft, workingThreads } = winner;
  const paceDetail = pace.expired
    ? "window reset"
    : pace.resetMissing
      ? `${fmtPct(pace.weeklyLeft)} left, reset unknown`
      : `${fmtPct(pace.weeklyLeft)} left vs ${fmtPct(pace.expectedLeft)} expected`;
  const sessionDetail =
    sessionLeft !== null
      ? forced
        ? `, ${fmtPct(sessionLeft)} session left (forced below ${fmtPct(floor)} floor)`
        : `, ${fmtPct(sessionLeft)} session left (>= ${fmtPct(floor)} floor)`
      : "";
  const loadDetail = typeof workingThreads === "number" ? `, ${workingThreads} running` : "";
  let vs = "";
  if (loadTieBreakOver) {
    const otherLoad = typeof loadTieBreakOver.workingThreads === "number" ? `, ${loadTieBreakOver.workingThreads} running` : "";
    vs = `; tie-break by load within ${fmtPct(tieWindowPercent)} window over ${candidateLabel(loadTieBreakOver.candidate)} (${fmtSignedPct(loadTieBreakOver.pace.slack)} slack${otherLoad})`;
  } else if (runnerUp?.pace) {
    const otherLoad = typeof runnerUp.workingThreads === "number" ? `, ${runnerUp.workingThreads} running` : "";
    vs = `; beats ${candidateLabel(runnerUp.candidate)} (${fmtSignedPct(runnerUp.pace.slack)} slack${otherLoad})`;
  }
  return `${label}: ${fmtSignedPct(pace.slack)} weekly slack (${paceDetail})${sessionDetail}${loadDetail}${vs}`;
}

function sortBySlack(entries) {
  return [...entries].sort((a, b) => {
    const diff = b.pace.rawSlack - a.pace.rawSlack;
    return Math.abs(diff) > TIE_EPSILON ? diff : a.index - b.index;
  });
}

function rankPool(pool, { loadCounts, tieWindow }) {
  const bySlack = sortBySlack(pool);
  const top = bySlack[0];
  let winner = top;
  let runnerUpEntry = bySlack[1] ?? null;
  let loadTieBreakOver = null;
  if (loadCounts && bySlack.length > 1) {
    const inWindow = bySlack.filter((e) => top.pace.rawSlack - e.pace.rawSlack <= tieWindow + TIE_EPSILON);
    if (inWindow.length > 1) {
      const byLoad = [...inWindow].sort((a, b) => {
        const loadDiff = a.workingThreads - b.workingThreads;
        if (loadDiff !== 0) return loadDiff;
        const slackDiff = b.pace.rawSlack - a.pace.rawSlack;
        return Math.abs(slackDiff) > TIE_EPSILON ? slackDiff : a.index - b.index;
      });
      winner = byLoad[0];
      runnerUpEntry = byLoad[1];
      if (winner !== top) loadTieBreakOver = top;
    }
  }
  return { winner, runnerUpEntry, loadTieBreakOver };
}

function normalizeWorkingThreads(workingThreads, threads) {
  if (workingThreads && typeof workingThreads === "object" && !Array.isArray(workingThreads)) return workingThreads;
  if (Array.isArray(threads)) return countWorkingThreads(threads);
  return null;
}

/**
 * Pick the best provider/model (and effort) for `difficulty` (1-5) or `role` (`review`)
 * from `usage` accounts and optional live thread counts.
 */
export function pickCandidate({
  difficulty,
  role,
  accounts = [],
  minSession,
  long = false,
  short = false,
  instance,
  force = false,
  workingThreads = null,
  threads = null,
  nowMs = Date.now(),
  settings,
  accountsComplete = true,
} = {}) {
  const { difficulty: diffNum, role: roleKey, floor, config } = validatePickFlags({ difficulty, role, minSession, long, short, settings });
  const targetLabel = diffNum !== null ? `difficulty ${diffNum}` : `role "${roleKey}"`;
  const targetFields = diffNum !== null ? { difficulty: diffNum } : { role: roleKey };
  const onlyInstance = typeof instance === "string" && instance.trim() ? instance.trim() : null;
  let candidates = diffNum !== null ? config.difficulties[String(diffNum)] : config.roles[roleKey];
  if (onlyInstance) {
    candidates = candidates.filter((c) => c.instance === onlyInstance);
    if (candidates.length === 0) {
      throw new Error(`No candidate for ${targetLabel} on instance "${onlyInstance}"`);
    }
  }

  const byInstance = new Map();
  for (const a of Array.isArray(accounts) ? accounts : []) {
    if (a && typeof a.instanceId === "string" && !byInstance.has(a.instanceId)) byInstance.set(a.instanceId, a);
  }
  const loadCounts = normalizeWorkingThreads(workingThreads, threads);
  const loadOf = (inst) => {
    if (!loadCounts) return null;
    const raw = Object.hasOwn(loadCounts, inst) ? loadCounts[inst] : 0;
    return Number.isFinite(raw) && raw >= 0 ? raw : 0;
  };

  const eligible = [];
  const belowFloorEntries = [];
  const noLimits = [];
  const unauthenticated = [];
  const dropped = [];

  for (const [index, candidate] of candidates.entries()) {
    const account = byInstance.get(candidate.instance) ?? null;
    const unusable = roleKey !== null ? machineUnusableReason(account, { accountsComplete }) : null;
    if (unusable) {
      dropped.push({
        instance: candidate.instance,
        model: candidate.model,
        ...(candidate.effort ? { effort: candidate.effort } : {}),
        reason: unusable,
      });
      continue;
    }
    if (account && isUnauthenticated(account)) {
      unauthenticated.push({ index, candidate, dropReason: `unauthenticated (${account.authStatus})` });
      continue;
    }
    if (!account) {
      noLimits.push({ index, candidate, dropReason: "no account data" });
      continue;
    }
    if (!account.limitsAvailable || !Array.isArray(account.windows)) {
      const notice = account.limitsNotice ? ` (${account.limitsNotice})` : "";
      noLimits.push({ index, candidate, dropReason: `no limits data${notice}` });
      continue;
    }
    const weeklyWindow = findCandidateWindow(account.windows, candidate.weeklyWindowId, candidate.instance);
    if (!weeklyWindow) {
      noLimits.push({ index, candidate, dropReason: `missing weekly window "${candidate.weeklyWindowId ?? ""}"` });
      continue;
    }
    const pace = computeWeeklyPace(weeklyWindow, {
      nowMs,
      windowMs: candidate.weeklyWindowMs ?? DEFAULT_WEEKLY_WINDOW_MS,
    });
    if (!pace) {
      noLimits.push({ index, candidate, dropReason: `invalid weekly window "${candidate.weeklyWindowId}"` });
      continue;
    }

    let sessionLeft = null;
    let sessionExpired = false;
    if (!candidate.sessionWindowId) {
      noLimits.push({ index, candidate, dropReason: "no session window configured" });
      continue;
    }
    const sessionWindow = findCandidateWindow(account.windows, candidate.sessionWindowId, candidate.instance);
    if (!sessionWindow) {
      noLimits.push({ index, candidate, dropReason: `missing session window "${candidate.sessionWindowId}"` });
      continue;
    }
    const sessionResetMs = parseResetMs(sessionWindow.resetsAt);
    if (sessionResetMs !== null && sessionResetMs < nowMs) {
      sessionLeft = 100;
      sessionExpired = true;
    } else {
      const rem = windowRemainingPercent(sessionWindow);
      if (rem === null) {
        noLimits.push({ index, candidate, dropReason: `invalid session window "${candidate.sessionWindowId}"` });
        continue;
      }
      sessionLeft = round1(rem);
      if (rem < floor) {
        const resetsAt = sessionResetMs !== null ? new Date(sessionResetMs).toISOString() : null;
        dropped.push({
          instance: candidate.instance,
          model: candidate.model,
          ...(candidate.effort ? { effort: candidate.effort } : {}),
          reason: `session ${fmtPct(sessionLeft)} below ${fmtPct(floor)} floor`,
        });
        belowFloorEntries.push({
          index,
          candidate,
          pace,
          sessionLeft,
          sessionExpired: false,
          workingThreads: loadOf(candidate.instance),
          windowId: candidate.sessionWindowId,
          label: typeof sessionWindow.label === "string" ? sessionWindow.label : null,
          percentLeft: sessionLeft,
          floor,
          resetsAt,
        });
        continue;
      }
    }

    eligible.push({ index, candidate, pace, sessionLeft, sessionExpired, workingThreads: loadOf(candidate.instance) });
  }

  for (const item of [...noLimits, ...unauthenticated]) {
    dropped.push({
      instance: item.candidate.instance,
      model: item.candidate.model,
      ...(item.candidate.effort ? { effort: item.candidate.effort } : {}),
      reason: item.dropReason,
    });
  }

  const winningPool = eligible.length > 0 ? eligible : force && belowFloorEntries.length > 0 ? belowFloorEntries : null;
  if (winningPool) {
    const forced = eligible.length === 0;
    const tieWindow = config.tieWindowPercent;
    const { winner, runnerUpEntry, loadTieBreakOver } = rankPool(winningPool, { loadCounts, tieWindow });
    const { candidate, pace, sessionLeft, sessionExpired, workingThreads: winnerLoad } = winner;
    return {
      ...targetFields,
      instance: candidate.instance,
      model: candidate.model,
      ...(candidate.effort ? { effort: candidate.effort } : {}),
      ...(candidate.reviewMethod ? { reviewMethod: candidate.reviewMethod } : {}),
      ...(roleKey !== null ? { reviewWith: reviewWithFor(candidate) } : {}),
      reason: formatWinReason(winner, runnerUpEntry, { floor, tieWindowPercent: tieWindow, loadTieBreakOver, forced }),
      ...(forced ? { forced: true } : {}),
      ...(loadTieBreakOver ? { tieBreak: "load" } : {}),
      ...(typeof winnerLoad === "number" ? { workingThreads: winnerLoad } : {}),
      pace: {
        weeklyWindowId: candidate.weeklyWindowId,
        weeklyLeft: pace.weeklyLeft,
        expectedLeft: pace.expectedLeft,
        slack: pace.slack,
        resetsAt: pace.resetsAt,
        ...(pace.resetMissing ? { resetMissing: true } : {}),
        ...(pace.expired ? { expired: true } : {}),
        ...(candidate.sessionWindowId ? { sessionWindowId: candidate.sessionWindowId } : {}),
        sessionLeft,
        ...(sessionExpired ? { sessionExpired: true } : {}),
      },
      floor,
      runnerUp: runnerUpEntry ? summarizeCandidate(runnerUpEntry) : null,
      ...(dropped.length ? { dropped } : {}),
    };
  }

  // Fallback: unauthenticated or no-limits candidates are dropped unless they are the only options left.
  const fallbackPool = noLimits.length > 0 ? noLimits : unauthenticated;
  if (fallbackPool.length > 0) {
    const winner = fallbackPool[0];
    const runnerUpEntry = fallbackPool[1] ?? null;
    const { candidate, dropReason } = winner;
    const winnerLoad = loadOf(candidate.instance);
    const loadDetail = typeof winnerLoad === "number" ? `, ${winnerLoad} running` : "";
    const remainingDropped = dropped.filter((d) => !(d.instance === candidate.instance && d.model === candidate.model && d.reason === dropReason));
    return {
      ...targetFields,
      instance: candidate.instance,
      model: candidate.model,
      ...(candidate.effort ? { effort: candidate.effort } : {}),
      ...(candidate.reviewMethod ? { reviewMethod: candidate.reviewMethod } : {}),
      ...(roleKey !== null ? { reviewWith: reviewWithFor(candidate) } : {}),
      reason: `${candidateLabel(candidate)} (fallback: ${dropReason}; only option left${loadDetail})`,
      fallback: true,
      ...(typeof winnerLoad === "number" ? { workingThreads: winnerLoad } : {}),
      pace: null,
      floor,
      runnerUp: runnerUpEntry
        ? { ...summarizeCandidate({ ...runnerUpEntry, workingThreads: loadOf(runnerUpEntry.candidate.instance) }), fallback: true }
        : null,
      ...(remainingDropped.length ? { dropped: remainingDropped } : {}),
    };
  }

  // A role with no candidate this machine can run (every one dropped as unusable here): the thread reviews its own work.
  if (roleKey !== null && !belowFloorEntries.length) {
    // An instance asked for by name that can't run here is refused, not swapped for a self-review.
    if (onlyInstance) {
      const why = dropped.find((d) => d.instance === onlyInstance)?.reason ?? "not usable on this machine";
      throw Object.assign(new Error(`Instance "${onlyInstance}" can't review on this machine: ${why}`), { code: "no-eligible-candidate", details: { ...targetFields, floor, dropped, belowFloor: [] } });
    }
    const summary = dropped.map((d) => `${d.instance}/${d.model} (${d.reason})`).join(", ");
    return {
      ...targetFields,
      instance: null,
      model: null,
      reviewMethod: SELF_REVIEW_METHOD,
      reviewWith: reviewWithFor(null),
      selfReview: true,
      reason: `no ${targetLabel} candidate can run on this machine${summary ? ` (${summary})` : ""}: the thread reviews its own work with ${SELF_REVIEW_METHOD}`,
      fallback: true,
      pace: null,
      floor,
      runnerUp: null,
      ...(dropped.length ? { dropped } : {}),
    };
  }

  const belowFloor = belowFloorEntries.map((e) => ({
    instance: e.candidate.instance,
    model: e.candidate.model,
    ...(e.candidate.effort ? { effort: e.candidate.effort } : {}),
    windowId: e.windowId,
    ...(e.label ? { label: e.label } : {}),
    percentLeft: e.percentLeft,
    floor: e.floor,
    resetsAt: e.resetsAt,
  }));
  const summary = dropped.map((d) => `${d.instance}/${d.model} (${d.reason})`).join(", ");
  const err = new Error(`No eligible candidate for ${targetLabel} (session floor ${fmtPct(floor)})${summary ? `: ${summary}` : ""}`);
  err.code = "no-eligible-candidate";
  err.details = { ...targetFields, floor, dropped, belowFloor };
  throw err;
}

/** Read usage and active thread counts through `worker` (or injected readers) and run `pickCandidate`. */
export async function resolveAutoPick(
  worker,
  { difficulty, role, minSession, long = false, short = false, instance, force = false, now, settings, readUsage, readLoad } = {},
) {
  const [summary, workingThreads] = await Promise.all([
    readUsage ? readUsage() : worker.usage.read(),
    readLoad ? readLoad() : readWorkingThreads(worker),
  ]);
  return pickCandidate({
    difficulty,
    role,
    accounts: summary?.accounts ?? [],
    minSession,
    long: Boolean(long),
    short: Boolean(short),
    instance,
    force: Boolean(force),
    workingThreads,
    nowMs: now ? now() : Date.now(),
    settings,
    // T3 reads every provider cache on this machine; another backend only its own account (lib/backend/*/usage.js).
    // An empty list says nothing (no caches read): not every instance taken as missing then.
    accountsComplete: (!worker?.backend || worker.backend === "t3") && (summary?.accounts?.length ?? 0) > 0,
  });
}
