import { pickSettings, readSettings } from "../state/settings.js";
import { withTimeout } from "../timeouts.js";

/**
 * Usage-paced provider/model selection (`pick`, and `launch --model auto --role ...`).
 *
 * The role-to-candidate table, default 5-hour session floors and load tie-break window live
 * here in one place (DEFAULT_PICK_ROLES, DEFAULT_PICK_FLOORS, DEFAULT_TIE_WINDOW_PERCENT)
 * and can be overridden in `settings.json` under `pick.roles`, `pick.floors` and
 * `pick.tieWindowPercent`.
 *
 * Windows are matched strictly by their `id` from `usage` (never by label):
 * - Claude (`claudeAgent`): `five_hour` (session), `seven_day` (weekly)
 * - Antigravity Gemini: `gemini-5h` (session), `gemini-weekly` (weekly)
 * - Antigravity Claude & GPT: `3p-5h` (session), `3p-weekly` (weekly)
 * - Codex (`codex`): `primary` (session), `secondary` (weekly)
 */

/** Default weekly window length in milliseconds (7 days). */
export const DEFAULT_WEEKLY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** Default 5-hour (session) floor percents. Overridable via `settings.json` `pick.floors`. */
export const DEFAULT_PICK_FLOORS = Object.freeze({
  default: 15,
  long: 20,
  short: 10,
});

/**
 * Slack difference (in percentage points) within which top candidates tie-break by active
 * thread load (fewest threads working right now on that provider instance).
 * Overridable via `settings.json` `pick.tieWindowPercent`.
 */
export const DEFAULT_TIE_WINDOW_PERCENT = 7;

/** Thread statuses that count as actively working on a provider instance for load tie-breaking. */
export const WORKING_THREAD_STATUSES = Object.freeze(new Set(["running", "starting", "queued"]));

/** Bounded wait for listing live threads for load tie-breaking (falls back to null on failure). */
export const WORKING_THREADS_TIMEOUT_MS = 3000;

/**
 * Default role-to-candidate table in tie-break priority order (primary first).
 * Overridable via `settings.json` `pick.roles`.
 */
export const DEFAULT_PICK_ROLES = Object.freeze({
  opus: Object.freeze([
    Object.freeze({
      instance: "claudeAgent",
      model: "opus",
      sessionWindowId: "five_hour",
      weeklyWindowId: "seven_day",
    }),
    Object.freeze({
      instance: "antigravity",
      model: "gemini-4-neon",
      sessionWindowId: "gemini-5h",
      weeklyWindowId: "gemini-weekly",
    }),
  ]),
  sonnet: Object.freeze([
    Object.freeze({
      instance: "claudeAgent",
      model: "sonnet",
      sessionWindowId: "five_hour",
      weeklyWindowId: "seven_day",
    }),
    Object.freeze({
      instance: "antigravity",
      model: "gemini-4-hydrogen",
      sessionWindowId: "gemini-5h",
      weeklyWindowId: "gemini-weekly",
    }),
    Object.freeze({
      instance: "antigravity",
      model: "claude-sonnet-5-5",
      sessionWindowId: "3p-5h",
      weeklyWindowId: "3p-weekly",
    }),
  ]),
  review: Object.freeze([
    Object.freeze({
      instance: "codex",
      model: "gpt-6.2-sol",
      sessionWindowId: "primary",
      weeklyWindowId: "secondary",
      reviewMethod: "Codex review skill",
    }),
    Object.freeze({
      instance: "antigravity",
      model: "gemini-4-neon",
      effort: "medium",
      sessionWindowId: "gemini-5h",
      weeklyWindowId: "gemini-weekly",
      reviewMethod: "explicit review prompt",
    }),
    Object.freeze({
      instance: "claudeAgent",
      model: "opus",
      sessionWindowId: "five_hour",
      weeklyWindowId: "seven_day",
      reviewMethod: "/code-review",
    }),
  ]),
});

const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const UNAUTHENTICATED_STATUSES = new Set(["unauthenticated", "expired", "logged_out", "logged-out", "error", "revoked"]);
const TIE_EPSILON = 1e-9;

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const round1 = (n) => Math.round(n * 10) / 10 || 0;
const fmtPct = (n) => (Number.isInteger(n) ? `${n}%` : `${n.toFixed(1)}%`);
const fmtSignedPct = (n) => `${n > 0 ? "+" : ""}${fmtPct(n)}`;

function nonEmptyString(v) {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

function validPercent(v) {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100 ? v : null;
}

function normalizeCandidate(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const instance = nonEmptyString(raw.instance);
  const model = nonEmptyString(raw.model);
  if (!instance || !model) return null;
  const effort = nonEmptyString(raw.effort);
  const sessionWindowId = nonEmptyString(raw.sessionWindowId);
  const weeklyWindowId = nonEmptyString(raw.weeklyWindowId);
  const reviewMethod = nonEmptyString(raw.reviewMethod);
  const weeklyWindowMs =
    typeof raw.weeklyWindowMs === "number" && Number.isFinite(raw.weeklyWindowMs) && raw.weeklyWindowMs > 0
      ? raw.weeklyWindowMs
      : typeof raw.weeklyWindowDays === "number" && Number.isFinite(raw.weeklyWindowDays) && raw.weeklyWindowDays > 0
        ? raw.weeklyWindowDays * 24 * 60 * 60 * 1000
        : null;
  return {
    instance,
    model,
    ...(effort ? { effort } : {}),
    ...(sessionWindowId ? { sessionWindowId } : {}),
    ...(weeklyWindowId ? { weeklyWindowId } : {}),
    ...(weeklyWindowMs ? { weeklyWindowMs } : {}),
    ...(reviewMethod ? { reviewMethod } : {}),
  };
}

/**
 * Effective pick configuration: defaults merged with `settings.json`'s `pick.floors`,
 * `pick.tieWindowPercent` and `pick.roles`. Invalid override entries fall back cleanly.
 */
export function resolvePickConfig(settings = readSettings()) {
  const raw = pickSettings(settings);
  const rawFloors = raw.floors && typeof raw.floors === "object" && !Array.isArray(raw.floors) ? raw.floors : {};
  const floors = {
    default: validPercent(rawFloors.default) ?? DEFAULT_PICK_FLOORS.default,
    long: validPercent(rawFloors.long) ?? DEFAULT_PICK_FLOORS.long,
    short: validPercent(rawFloors.short) ?? DEFAULT_PICK_FLOORS.short,
  };
  const tieWindowPercent = validPercent(raw.tieWindowPercent) ?? DEFAULT_TIE_WINDOW_PERCENT;
  const roles = { ...DEFAULT_PICK_ROLES };
  const rawRoles = raw.roles && typeof raw.roles === "object" && !Array.isArray(raw.roles) ? raw.roles : {};
  for (const [name, list] of Object.entries(rawRoles)) {
    const key = name.trim().toLowerCase();
    if (!key || RESERVED_KEYS.has(key) || !Array.isArray(list)) continue;
    const normalized = list.map(normalizeCandidate).filter(Boolean);
    if (normalized.length > 0) roles[key] = normalized;
  }
  return { floors, tieWindowPercent, roles };
}

/** Parse `--min-session <percent>` (0-100, optional trailing `%`). */
export function parseMinSession(raw, flag = "--min-session") {
  const s = String(raw ?? "").trim();
  const m = /^(\d+(?:\.\d+)?)\s*%?$/.exec(s);
  const n = m ? Number(m[1]) : NaN;
  if (!m || !Number.isFinite(n) || n < 0 || n > 100) {
    throw new Error(`Invalid ${flag} "${raw}" (expected a percent 0-100)`);
  }
  return n;
}

/** Resolve the effective 5-hour session floor from flags and config (`--long`/`--short` are floor shortcuts only). */
export function resolveFloor({ minSession, long = false, short = false, floors = DEFAULT_PICK_FLOORS } = {}) {
  if (long && short) throw new Error("use only one of --long or --short");
  if (minSession !== undefined && minSession !== null && minSession !== "") return parseMinSession(minSession);
  if (long) return floors.long;
  if (short) return floors.short;
  return floors.default;
}

/** Whether `--model` asks for usage-paced auto-selection (`--model auto`). */
export function isAutoModel(model) {
  return typeof model === "string" && model.trim().toLowerCase() === "auto";
}

/** Validate `pick` flags (`--role`, `--min-session`, `--long`/`--short`) before reading usage. */
export function validatePickFlags({ role, minSession, long = false, short = false, settings } = {}) {
  const config = resolvePickConfig(settings);
  const roleKey = nonEmptyString(role)?.toLowerCase() ?? null;
  const roleNames = Object.keys(config.roles);
  if (!roleKey) throw new Error(`pick requires --role <${roleNames.join("|")}>`);
  if (!Object.hasOwn(config.roles, roleKey)) {
    throw new Error(`Unknown role "${role}" (available: ${roleNames.join(", ")})`);
  }
  const floor = resolveFloor({ minSession, long, short, floors: config.floors });
  return { role: roleKey, floor, config };
}

/** Validate `--role` for `launch --model auto` (and `next --model auto`) before reading usage or settling. */
export function validateAutoLaunchRole(role, { minSession, long = false, short = false, settings } = {}) {
  const config = resolvePickConfig(settings);
  resolveFloor({ minSession, long, short, floors: config.floors });
  const key = nonEmptyString(role)?.toLowerCase() ?? null;
  const launchRoles = Object.keys(config.roles).filter((r) => r !== "review");
  if (!key) throw new Error(`launch --model auto requires --role <${launchRoles.join("|")}>`);
  if (key === "review") throw new Error('launch --model auto does not take --role review (use "pick --role review" to choose a review method)');
  if (!Object.hasOwn(config.roles, key)) {
    throw new Error(`Unknown role "${role}" (available: ${launchRoles.join(", ")})`);
  }
  return key;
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

function windowRemainingPercent(w) {
  if (!w || typeof w !== "object") return null;
  if (Number.isFinite(w.remainingPercent)) return clamp(w.remainingPercent, 0, 100);
  if (Number.isFinite(w.usedPercent)) return clamp(100 - w.usedPercent, 0, 100);
  return null;
}

function parseResetMs(value) {
  if (value == null || value === "") return null;
  const ms = typeof value === "number" ? value : Date.parse(String(value));
  return Number.isFinite(ms) ? ms : null;
}

function isUnauthenticated(account) {
  if (!account || typeof account.authStatus !== "string") return false;
  return UNAUTHENTICATED_STATUSES.has(account.authStatus.trim().toLowerCase());
}

/**
 * Weekly pace for one window:
 *   expectedLeft = 100 * (timeUntilReset / windowLength)
 *   slack = actualLeft - expectedLeft
 * Positive slack means quota will go unused before reset; negative means burning ahead of pace.
 *
 * Edge cases:
 * - Missing/invalid `resetsAt`: `expectedLeft` is `null` and `slack` falls back conservatively to
 *   `actualLeft - 100` (so an untouched 100% rolling window has 0 slack and never invents phantom
 *   positive slack, while a partially used window still ranks by remaining quota).
 * - Expired window (`resetsAt < nowMs`): treated as freshly reset (`weeklyLeft: 100`,
 *   `expectedLeft: 100`, `slack: 0`, `expired: true`) so stale caches never claim bogus surplus.
 * - `resetsAt` beyond `nowMs + windowMs` (clock skew): clamped to `windowMs`.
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

function formatWinReason(winner, runnerUp, { floor, tieWindowPercent, loadTieBreakOver }) {
  const label = candidateLabel(winner.candidate);
  const { pace, sessionLeft, workingThreads } = winner;
  const paceDetail = pace.expired
    ? "window reset"
    : pace.resetMissing
      ? `${fmtPct(pace.weeklyLeft)} left, reset unknown`
      : `${fmtPct(pace.weeklyLeft)} left vs ${fmtPct(pace.expectedLeft)} expected`;
  const sessionDetail = sessionLeft !== null ? `, ${fmtPct(sessionLeft)} session left (>= ${fmtPct(floor)} floor)` : "";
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

function normalizeWorkingThreads(workingThreads, threads) {
  if (workingThreads && typeof workingThreads === "object" && !Array.isArray(workingThreads)) return workingThreads;
  if (Array.isArray(threads)) return countWorkingThreads(threads);
  return null;
}

/**
 * Pick the best provider/model for `role` from `usage` accounts (and optional live thread counts).
 * @param {{
 *   role: string,
 *   accounts: object[],
 *   minSession?: string | number,
 *   long?: boolean,
 *   short?: boolean,
 *   instance?: string,
 *   workingThreads?: Record<string, number> | null,
 *   threads?: object[] | null,
 *   nowMs?: number,
 *   settings?: object,
 * }} opts
 */
export function pickCandidate({
  role,
  accounts = [],
  minSession,
  long = false,
  short = false,
  instance,
  workingThreads = null,
  threads = null,
  nowMs = Date.now(),
  settings,
} = {}) {
  const { role: roleKey, floor, config } = validatePickFlags({ role, minSession, long, short, settings });
  const onlyInstance = nonEmptyString(instance);
  let candidates = config.roles[roleKey];
  if (onlyInstance) {
    candidates = candidates.filter((c) => c.instance === onlyInstance);
    if (candidates.length === 0) {
      throw new Error(`Role "${roleKey}" has no candidate for instance "${onlyInstance}"`);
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
  const noLimits = [];
  const unauthenticated = [];
  const dropped = [];

  for (const [index, candidate] of candidates.entries()) {
    const account = byInstance.get(candidate.instance) ?? null;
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
    const weeklyWindow = candidate.weeklyWindowId
      ? account.windows.find((w) => w?.id === candidate.weeklyWindowId) ?? null
      : null;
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

    const sessionWindow = candidate.sessionWindowId
      ? account.windows.find((w) => w?.id === candidate.sessionWindowId) ?? null
      : null;
    let sessionLeft = null;
    let sessionExpired = false;
    if (sessionWindow) {
      const sessionResetMs = parseResetMs(sessionWindow.resetsAt);
      if (sessionResetMs !== null && sessionResetMs < nowMs) {
        sessionLeft = 100;
        sessionExpired = true;
      } else {
        const rem = windowRemainingPercent(sessionWindow);
        if (rem !== null) {
          sessionLeft = round1(rem);
          if (rem < floor) {
            dropped.push({
              instance: candidate.instance,
              model: candidate.model,
              reason: `session ${fmtPct(sessionLeft)} below ${fmtPct(floor)} floor`,
            });
            continue;
          }
        }
      }
    }

    eligible.push({ index, candidate, pace, sessionLeft, sessionExpired, workingThreads: loadOf(candidate.instance) });
  }

  for (const item of [...noLimits, ...unauthenticated]) {
    dropped.push({ instance: item.candidate.instance, model: item.candidate.model, reason: item.dropReason });
  }

  if (eligible.length > 0) {
    const bySlack = sortBySlack(eligible);
    const top = bySlack[0];
    const tieWindow = config.tieWindowPercent;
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

    const { candidate, pace, sessionLeft, sessionExpired, workingThreads: winnerLoad } = winner;
    return {
      role: roleKey,
      instance: candidate.instance,
      model: candidate.model,
      ...(candidate.effort ? { effort: candidate.effort } : {}),
      ...(candidate.reviewMethod ? { reviewMethod: candidate.reviewMethod } : {}),
      reason: formatWinReason(winner, runnerUpEntry, { floor, tieWindowPercent: tieWindow, loadTieBreakOver }),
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
      role: roleKey,
      instance: candidate.instance,
      model: candidate.model,
      ...(candidate.effort ? { effort: candidate.effort } : {}),
      ...(candidate.reviewMethod ? { reviewMethod: candidate.reviewMethod } : {}),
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

  const summary = dropped.map((d) => `${d.instance}/${d.model} (${d.reason})`).join(", ");
  const err = new Error(`No eligible candidate for role "${roleKey}" (session floor ${fmtPct(floor)})${summary ? `: ${summary}` : ""}`);
  err.code = "no-eligible-candidate";
  err.details = { role: roleKey, floor, dropped };
  throw err;
}
