import { redactedError } from "../redact.js";
import { withTimeout } from "../timeouts.js";
import { INSTANCE_ACCESS_TIMEOUT_MS, WORKING_THREADS_TIMEOUT_MS, WORKING_THREAD_STATUSES, validatePickFlags } from "./pick-config.js";
import { fmtPct } from "./numbers.js";
import { expandCandidates, explainAccounts } from "./pick-accounts.js";
import { accountUnusableReason, evaluateCandidate } from "./pick-evaluate.js";
import { reviewWithFor, SELF_REVIEW_METHOD } from "./review.js";
import { codedError } from "../coded-error.js";

/**
 * Usage-paced selection for `pick` and `launch --model auto --difficulty <1-5>`: active-thread load counting,
 * slack/load ranking across every account, fallback and self-review selection, reason and `--explain` formatting, and
 * the reviewer a code-writing launch shows (pickReviewer; the review loop itself is in `review.js`). Which accounts a
 * tier covers is in `pick-accounts.js`, how one (account, model) is judged in `pick-evaluate.js`, defaults in
 * `config/pick.json` and overrides in `pick-config.js`.
 */

const TIE_EPSILON = 1e-9;

const fmtSignedPct = (n) => `${n > 0 ? "+" : ""}${fmtPct(n)}`;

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

/** `read()` of `worker`'s capability `group`, or null when the backend lacks it or the read fails or times out. */
async function readOrNull(worker, group, read, timeoutMs) {
  if (!worker?.supports?.(group)) return null;
  try {
    return await withTimeout(Promise.resolve().then(read), timeoutMs, `${group} read timed out`);
  } catch {
    return null;
  }
}

/**
 * Read active (`running`, `starting`, `queued`) thread counts per provider instance across all bots,
 * via the backend's `threads.list()`. Returns `null` if the backend cannot list threads or the read
 * fails/times out, so `pick` still succeeds from usage limits alone.
 */
export async function readWorkingThreads(worker, { timeoutMs = WORKING_THREADS_TIMEOUT_MS } = {}) {
  const threads = await readOrNull(worker, "threads", () => worker.threads.list(), timeoutMs);
  return Array.isArray(threads) ? countWorkingThreads(threads) : null;
}

function candidateLabel(c) {
  return `${c.instance}/${c.model}${c.effort ? ` (${c.effort})` : ""}`;
}

const effortField = (c) => (c.effort ? { effort: c.effort } : {});

function droppedRow(entry) {
  return { instance: entry.candidate.instance, model: entry.candidate.model, ...effortField(entry.candidate), reason: entry.reason };
}

function summarizeCandidate(entry, review) {
  const { candidate, pace, sessionLeft, workingThreads } = entry;
  return {
    instance: candidate.instance,
    model: candidate.model,
    ...effortField(candidate),
    ...(review && candidate.reviewMethod ? { reviewMethod: candidate.reviewMethod } : {}),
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

/** `pick --explain`'s `candidates`: every (account, model) the tier or role covered, how it fared and why. */
function explainCandidates(evaluated, picked) {
  return evaluated.map((e) => ({
    instance: e.candidate.instance,
    provider: e.provider,
    model: e.candidate.model,
    ...effortField(e.candidate),
    status: e.status,
    ...(e.pace ? { slack: e.pace.slack, weeklyLeft: e.pace.weeklyLeft, expectedLeft: e.pace.expectedLeft } : {}),
    ...(e.sessionLeft !== undefined ? { sessionLeft: e.sessionLeft } : {}),
    ...(typeof e.workingThreads === "number" ? { workingThreads: e.workingThreads } : {}),
    ...(e.reason ? { reason: e.reason } : {}),
    ...(e === picked ? { picked: true } : {}),
  }));
}

/** The fields every pick answer starts with, for the chosen candidate. */
function chosenFields(candidate, review) {
  return {
    instance: candidate.instance,
    model: candidate.model,
    ...effortField(candidate),
    ...(review && candidate.reviewMethod ? { reviewMethod: candidate.reviewMethod } : {}),
    ...(review ? { reviewWith: reviewWithFor(candidate) } : {}),
  };
}

function rankedAnswer(pool, { forced, review, config, floor, loadCounts, dropped }) {
  const tieWindow = config.tieWindowPercent;
  const { winner, runnerUpEntry, loadTieBreakOver } = rankPool(pool, { loadCounts, tieWindow });
  const { candidate, pace, sessionLeft, sessionExpired, workingThreads: winnerLoad } = winner;
  const answer = {
    ...chosenFields(candidate, review),
    reason: formatWinReason(winner, runnerUpEntry, { floor, tieWindowPercent: tieWindow, loadTieBreakOver, forced }),
    ...(forced ? { forced: true } : {}),
    ...(loadTieBreakOver ? { tieBreak: "load" } : {}),
    ...(typeof winnerLoad === "number" ? { workingThreads: winnerLoad } : {}),
    pace: {
      weeklyWindowId: winner.weeklyWindowId ?? candidate.weeklyWindowId,
      weeklyLeft: pace.weeklyLeft,
      expectedLeft: pace.expectedLeft,
      slack: pace.slack,
      resetsAt: pace.resetsAt,
      ...(pace.resetMissing ? { resetMissing: true } : {}),
      ...(pace.expired ? { expired: true } : {}),
      ...(sessionLeft !== null && candidate.sessionWindowId ? { sessionWindowId: candidate.sessionWindowId } : {}),
      sessionLeft,
      ...(sessionExpired ? { sessionExpired: true } : {}),
    },
    floor,
    runnerUp: runnerUpEntry ? summarizeCandidate(runnerUpEntry, review) : null,
    ...(dropped.length ? { dropped } : {}),
  };
  return { answer, winner };
}

/** Nothing ranked: the first candidate with no usage data, as the only option left. */
function fallbackAnswer(pool, { review, floor, dropped }) {
  const [winner, runnerUpEntry = null] = pool;
  const { candidate } = winner;
  const loadDetail = typeof winner.workingThreads === "number" ? `, ${winner.workingThreads} running` : "";
  const remainingDropped = dropped.filter((d) => !(d.instance === candidate.instance && d.model === candidate.model && d.reason === winner.reason));
  const answer = {
    ...chosenFields(candidate, review),
    reason: `${candidateLabel(candidate)} (fallback: ${winner.reason}; only option left${loadDetail})`,
    fallback: true,
    ...(typeof winner.workingThreads === "number" ? { workingThreads: winner.workingThreads } : {}),
    pace: null,
    floor,
    runnerUp: runnerUpEntry ? { ...summarizeCandidate(runnerUpEntry, review), fallback: true } : null,
    ...(remainingDropped.length ? { dropped: remainingDropped } : {}),
  };
  return { answer, winner };
}

/** The review role with no candidate this machine can run: the thread reviews its own work. */
function selfReviewAnswer({ targetLabel, floor, dropped }) {
  const summary = dropped.map((d) => `${d.instance}/${d.model} (${d.reason})`).join(", ");
  return {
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

function noEligibleError(message, details, hint) {
  return codedError(message, "no-eligible-candidate", { details, ...(hint ? { hint } : {}) });
}

/** The tier's or role's candidates, expanded to every account here and narrowed to `--instance` when given. */
function candidateEntries(templates, { accounts, config, onlyInstance, targetLabel }) {
  // An instance asked for by name stays a candidate even when it isn't here, so it is dropped with its reason.
  let entries = expandCandidates(templates, accounts, config.accounts, { keepInstance: onlyInstance });
  if (onlyInstance) {
    entries = entries.filter((e) => e.candidate.instance === onlyInstance);
    if (entries.length === 0) throw new Error(`No candidate for ${targetLabel} on instance "${onlyInstance}"`);
  }
  return entries;
}

/**
 * Pick the best provider/model (and effort) for `difficulty` (1-5) or `role` (`review`, `creative`) from the `usage` accounts and
 * optional live thread counts. Each tier's candidate runs on every account of its provider here, each paced on its
 * own; `pick.blocked` models and accounts this machine can't run are never chosen. `explain`: add `explain`
 * (`accounts`, `candidates`) to the answer, and to a no-eligible-candidate error's details.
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
  explain = false,
} = {}) {
  const { difficulty: diffNum, role: roleKey, floor, config } = validatePickFlags({ difficulty, role, minSession, long, short, settings });
  const review = roleKey === "review"; // only a review adds reviewWith, self-reviews and skips a failed auth check
  const targetLabel = diffNum !== null ? `difficulty ${diffNum}` : `role "${roleKey}"`;
  const targetFields = diffNum !== null ? { difficulty: diffNum } : { role: roleKey };
  const onlyInstance = typeof instance === "string" && instance.trim() ? instance.trim() : null;
  const templates = diffNum !== null ? config.difficulties[String(diffNum)] : config.roles[roleKey];
  const entries = candidateEntries(templates, { accounts, config, onlyInstance, targetLabel });

  const loadCounts = normalizeWorkingThreads(workingThreads, threads);
  const loadOf = (inst) => {
    if (!loadCounts) return null;
    const raw = Object.hasOwn(loadCounts, inst) ? loadCounts[inst] : 0;
    return Number.isFinite(raw) && raw >= 0 ? raw : 0;
  };
  const ctx = { floor, nowMs, blocked: config.blocked, accountsConfig: config.accounts, accountsComplete, loadOf, review };
  const evaluated = entries.map((e) => evaluateCandidate(e, ctx));
  const by = (status) => evaluated.filter((e) => e.status === status);
  const [eligible, belowFloor, noLimits] = [by("eligible"), by("belowFloor"), by("noLimits")];
  const dropped = [...by("dropped"), ...belowFloor, ...noLimits].sort((a, b) => a.index - b.index).map(droppedRow);
  const withExplain = (answer, winner = null) =>
    explain
      ? {
          ...answer,
          explain: {
            accounts: explainAccounts(accounts, { accountsConfig: config.accounts, loadOf, unusableReason: (a) => accountUnusableReason(a, a.instanceId, { accountsConfig: config.accounts, accountsComplete }) }),
            candidates: explainCandidates(evaluated, winner),
          },
        }
      : answer;

  const pool = eligible.length > 0 ? eligible : force && belowFloor.length > 0 ? belowFloor : null;
  if (pool) {
    const opts = { forced: eligible.length === 0, review, config, floor, loadCounts, dropped };
    const { answer, winner } = rankedAnswer(pool, opts);
    return withExplain({ ...targetFields, ...answer }, winner);
  }
  // Candidates with no usage data are dropped unless they are the only options left.
  if (noLimits.length > 0) {
    const { answer, winner } = fallbackAnswer(noLimits, { review, floor, dropped });
    return withExplain({ ...targetFields, ...answer }, winner);
  }
  if (review && !belowFloor.length) {
    // An instance asked for by name that can't run here is refused, not swapped for a self-review.
    if (onlyInstance) {
      const why = dropped.find((d) => d.instance === onlyInstance)?.reason ?? "not usable on this machine";
      throw noEligibleError(`Instance "${onlyInstance}" can't review on this machine: ${why}`, withExplain({ ...targetFields, floor, dropped, belowFloor: [] }));
    }
    return withExplain({ ...targetFields, ...selfReviewAnswer({ targetLabel, floor, dropped }) });
  }
  const belowFloorRows = belowFloor.map((e) => ({
    instance: e.candidate.instance,
    model: e.candidate.model,
    ...effortField(e.candidate),
    windowId: e.windowId,
    ...(e.label ? { label: e.label } : {}),
    percentLeft: e.sessionLeft,
    floor,
    resetsAt: e.resetsAt,
  }));
  const summary = dropped.map((d) => `${d.instance}/${d.model} (${d.reason})`).join(", ");
  const message = `No eligible candidate for ${targetLabel} (session floor ${fmtPct(floor)})${summary ? `: ${summary}` : ""}`;
  const hint = belowFloorRows.length
    ? "Wait for a window to reset (`belowFloor` says when), or add --force to pick the best one under its floor."
    : `No account here can run it (\`dropped\` says why): \`pick ${diffNum !== null ? `--difficulty ${diffNum}` : `--role ${roleKey}`} --explain\` shows the accounts, or pass an explicit --instance and --model.`;
  throw noEligibleError(message, withExplain({ ...targetFields, floor, dropped, belowFloor: belowFloorRows }), hint);
}

/**
 * Read usage and active thread counts through `worker` (or injected readers), mark each account the backend won't start
 * a thread on in the target project (`instances.disabled`: `project`, else the project of the T3 thread `threadId`;
 * `disabledReason`, which every pick drops it for; a backend that can't say marks none) and run `pickCandidate`.
 */
export async function resolveAutoPick(
  worker,
  { difficulty, role, minSession, long = false, short = false, instance, force = false, now, settings, project, threadId, readUsage, readLoad, explain = false } = {},
) {
  const load = Promise.resolve().then(() => (readLoad ? readLoad() : readWorkingThreads(worker)));
  load.catch(() => {}); // awaited below; a usage read that throws first must not leave its rejection unhandled
  const accounts = (await (readUsage ? readUsage() : worker.usage.read()))?.accounts ?? [];
  const instances = [...accounts.map((a) => a?.instanceId), instance];
  const disabled = readOrNull(worker, "instances", () => worker.instances.disabled({ project, threadId, instances }), INSTANCE_ACCESS_TIMEOUT_MS);
  const [workingThreads, off] = await Promise.all([load, disabled]);
  const marked = off ? accounts.map((a) => (Object.hasOwn(off, a?.instanceId) ? { ...a, disabledReason: off[a.instanceId] } : a)) : accounts;
  return pickCandidate({
    difficulty,
    role,
    accounts: marked,
    minSession,
    long: Boolean(long),
    short: Boolean(short),
    instance,
    force: Boolean(force),
    workingThreads,
    nowMs: now ? now() : Date.now(),
    settings,
    explain: Boolean(explain),
    // T3 reads every provider cache on this machine; another backend only its own account (lib/backend/*/usage.js).
    // An empty list says nothing (no caches read): not every instance taken as missing then.
    accountsComplete: (!worker?.backend || worker.backend === "t3") && accounts.length > 0,
  });
}

/** The thread's own review, when nothing can be picked (no usage, or nothing usable here). */
function selfReviewer(reason) {
  return { instance: null, model: null, reviewMethod: SELF_REVIEW_METHOD, reviewWith: reviewWithFor(null), selfReview: true, reason };
}

/**
 * Who would review now, for the launch's output: `{ instance, model, effort?, reviewMethod?, reviewWith, reason,
 * selfReview?, fallback?, forced? }`. The thread picks again before each round. Never fails a launch: a pick that
 * can't be made falls back to the thread's own review, with the reason. Under its floor is no reason to skip a
 * review: the floor is forced.
 */
export async function pickReviewer(worker, { settings, now, project, readUsage, readLoad, resolve = resolveAutoPick } = {}) {
  try {
    const p = await resolve(worker, { role: "review", force: true, settings, now, project, readUsage, readLoad });
    if (!p.instance) return selfReviewer(p.reason);
    return {
      instance: p.instance,
      model: p.model ?? null,
      ...(p.effort ? { effort: p.effort } : {}),
      // A candidate configured without one: an explicit review prompt, never Claude's /code-review on another provider.
      ...(p.reviewMethod ? { reviewMethod: p.reviewMethod } : {}),
      reviewWith: p.reviewWith ?? reviewWithFor(p),
      reason: p.reason,
      ...(p.fallback ? { fallback: true } : {}),
      ...(p.forced ? { forced: true } : {}),
    };
  } catch (e) {
    return selfReviewer(`no reviewer could be picked (${redactedError(e)}): the thread reviews its own work`);
  }
}
