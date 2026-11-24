import { fmtPct, parseResetMs, round1 } from "./numbers.js";
import { parsePauseAt, pauseOn, resolvePauseThresholds, RESUME_MARGIN_MS } from "./pause/policy.js";
import { resolvePickConfig } from "./pick-config.js";
import { filterWindowsForModel, prefixedWindows, windowIdMatches, windowRemainingPercent, windowScope, windowsForModel } from "./windows.js";

/**
 * The pre-launch usage-floor gate: whether a `launch` (and `next`'s launch, a held launch's start and `launch --dry-run`)
 * starts its turn now or is held until a relevant window resets (the queue is lib/state/held-launch-store.js, the
 * watcher's side lib/watcher/held-launch-watch.js). Decides only: the gates return `{ ok: true }` (with `picked` for an
 * auto pick) or `{ hold: { reason, blockedBy, expectedStartAt, … } }`, and the caller holds, records and reports.
 * Settings, the bot config and usage come in from the caller; nothing here reads a state file. Launch, next, the held-launch
 * watch and the dry run call the floor policy below directly today; the gates are what they move onto, one at a time.
 */

/** Earliest expected start time among candidate-level blocks (first relevant window reset + margin). */
export function earliestResetStartAt(blockedBy, { marginMs = RESUME_MARGIN_MS } = {}) {
  const times = (Array.isArray(blockedBy) ? blockedBy : [])
    .map((b) => parseResetMs(b?.resetsAt))
    .filter((ms) => ms !== null);
  if (!times.length) return null;
  return new Date(Math.min(...times) + marginMs).toISOString();
}

/** Human-readable one-line reason for a held auto-picked launch. */
export function buildAutoHoldReason({ difficulty, floor, blockedBy = [], expectedStartAt = null }) {
  const parts = blockedBy.map(
    (b) => `${b.instance}/${b.model} ${b.windowId} ${fmtPct(b.percentLeft)} < ${fmtPct(b.floor)}${b.resetsAt ? ` (resets ${b.resetsAt})` : ""}`,
  );
  const when = expectedStartAt ? `; expected start ${expectedStartAt}` : "";
  return `Held: all difficulty ${difficulty} candidates below ${fmtPct(floor)} session floor${parts.length ? ` (${parts.join(", ")})` : ""}${when}`;
}

/**
 * Pre-launch floor check for an explicit `--model <id>` launch.
 * Judges only the windows that apply to `(instanceId, model)` via the shared model-to-window mapping.
 * `floor`: the thread's pause thresholds `{ session, weekly }` (each window against its own, as the low-usage pause
 * judges it: lib/usage/windows.js windowScope; null = none), or one number for every window. `minSession` adds to the
 * 5-hour window's. Never blocks when usage data is absent or unavailable.
 */
export function checkExplicitLaunchFloor({
  accounts = [],
  instanceId,
  model,
  floor = null,
  minSession = null,
  nowMs = Date.now(),
  config = null,
  marginMs = RESUME_MARGIN_MS,
} = {}) {
  const floors = floor !== null && typeof floor === "object" ? { session: floor.session ?? null, weekly: floor.weekly ?? null } : { session: floor, weekly: floor };
  if (floors.session === null && floors.weekly === null && minSession === null) return { ok: true };
  const account = (Array.isArray(accounts) ? accounts : []).find((a) => a?.instanceId === instanceId) ?? null;
  if (!account || !account.limitsAvailable || !Array.isArray(account.windows)) return { ok: true };

  // A second account of a provider (`claude-work`) maps its windows by its driver, as its first account does.
  const provider = typeof account.driver === "string" ? account.driver : null;
  const mapping = windowsForModel(instanceId, model, config, provider);
  const relevant = filterWindowsForModel(account.windows, { instanceId, model, config, provider });
  const allowPrefix = prefixedWindows(instanceId, provider, config);
  const blockedBy = [];

  for (const w of relevant) {
    const resetsAtMs = parseResetMs(w?.resetsAt);
    if (resetsAtMs !== null && resetsAtMs < nowMs) continue;
    const rem = windowRemainingPercent(w);
    if (rem === null) continue;
    const isSession = mapping?.sessionWindowId ? windowIdMatches(w.id, mapping.sessionWindowId, { allowPrefix }) : false;
    const own = floors[windowScope(w, { instanceId, model, config, provider })];
    const effectiveFloor = isSession ? Math.max(own ?? -1, minSession ?? -1) : own ?? -1;
    if (effectiveFloor >= 0 && rem < effectiveFloor) {
      blockedBy.push({
        instance: instanceId,
        model,
        windowId: w.id ?? "unknown",
        ...(typeof w.label === "string" && w.label ? { label: w.label } : {}),
        percentLeft: round1(rem),
        floor: effectiveFloor,
        resetsAt: resetsAtMs !== null ? new Date(resetsAtMs).toISOString() : null,
      });
    }
  }

  if (!blockedBy.length) return { ok: true };

  // For one explicit model, all of its blocking windows must reset before it clears the floor.
  const resetTimes = blockedBy.map((b) => parseResetMs(b.resetsAt));
  const expectedStartAt = resetTimes.every((ms) => ms !== null)
    ? new Date(Math.max(...resetTimes) + marginMs).toISOString()
    : null;
  const parts = blockedBy.map(
    (b) => `${b.windowId} ${fmtPct(b.percentLeft)} < ${fmtPct(b.floor)}${b.resetsAt ? ` (resets ${b.resetsAt})` : ""}`,
  );
  const when = expectedStartAt ? `; expected start ${expectedStartAt}` : "";
  const reason = `Held: ${instanceId}/${model} under usage floor (${parts.join(", ")})${when}`;
  return { ok: false, blockedBy, expectedStartAt, reason };
}

/**
 * A new thread's own pause thresholds from `launch`'s flags (`values` as parsed from argv): both off when `noPause`
 * (lib/cli/thread-pause.js launchNoPause: "flag" for `--no-pause`, "force" for a `--force` launch with none of its
 * own), else each of `--pause-at` / `--pause-at-weekly` given (parsePauseAt; throws on a bad one), and none otherwise.
 */
export function ownPauseFromFlags(values = {}, { noPause = null } = {}) {
  if (noPause) return { pauseAt: null, pauseAtWeekly: null };
  return {
    ...(values["pause-at"] !== undefined ? { pauseAt: parsePauseAt(values["pause-at"]) } : {}),
    ...(values["pause-at-weekly"] !== undefined ? { pauseAtWeekly: parsePauseAt(values["pause-at-weekly"], "--pause-at-weekly") } : {}),
  };
}

/** `a ?? b ?? …` over the caller's instance fallback list. */
const firstInstance = (instances) => (instances.length ? instances.reduceRight((fallback, v) => v ?? fallback) : undefined);

/**
 * Pre-launch floor gate for an explicit `--model <id>`. Resolves the thread's pause thresholds (`ownPause`, then the
 * bot's in `notifyConfig`, then the dispatcher's in `settings`: resolvePauseThresholds); with none on and no
 * `minSession` nothing can hold it, and usage isn't read. Otherwise reads usage (`readUsage()`; a failure or no summary
 * never holds) and checks the model's windows (checkExplicitLaunchFloor).
 * `instances`: the caller's own instance fallback, in order, the first non-null one judged (`a ?? b ?? c`): launch's
 * `[modelSelection.instanceId, instanceId, worker.backend]`, next's `[v.instance, launchWorker.backend]`, a held
 * launch's `[a.floorInstance, a.instance, entry.backend]`.
 * `settings` and `readUsage` are required (a missing one throws): left out, the pause defaults would come from the
 * real settings file, and a missing reader would read as "usage unreadable" and never hold.
 * Returns `{ ok: true }` or `{ hold: { reason, blockedBy, expectedStartAt, instance } }`.
 */
export async function explicitFloorGate({
  bot,
  ownPause = {},
  notifyConfig = null,
  settings,
  minSession = null,
  readUsage,
  instances = [],
  model,
  now = Date.now,
  marginMs = RESUME_MARGIN_MS,
} = {}) {
  if (settings === undefined || settings === null) throw new TypeError("explicitFloorGate: settings is required");
  if (typeof readUsage !== "function") throw new TypeError("explicitFloorGate: readUsage must be a function");
  const floor = resolvePauseThresholds({ bot, ...ownPause }, notifyConfig, settings);
  if (!pauseOn(floor) && minSession === null) return { ok: true };
  let summary = null;
  try {
    summary = await readUsage();
  } catch {
    summary = null;
  }
  if (!summary) return { ok: true };
  const instance = firstInstance(instances);
  const check = checkExplicitLaunchFloor({
    accounts: summary.accounts ?? [],
    instanceId: instance,
    model,
    floor,
    minSession,
    nowMs: now(),
    config: resolvePickConfig(settings),
    marginMs,
  });
  if (check.ok) return { ok: true };
  return { hold: { reason: check.reason, blockedBy: check.blockedBy, expectedStartAt: check.expectedStartAt, instance } };
}

/**
 * `--model auto --difficulty <1-5>`: runs the caller's pick (`pick()`, its resolveAutoPick call with its own options)
 * and returns `{ ok: true, picked }`. When every candidate is below its floor (`no-eligible-candidate` with
 * `details.belowFloor`) and the launch isn't `force`d, returns `{ hold: { reason, blockedBy, expectedStartAt, floor } }`
 * instead: it starts at the first relevant reset (earliestResetStartAt). `floor` is the one the reason names; left
 * undefined it is the pick's own (`details.floor`, as a held launch's recheck names it). Any other error is thrown.
 */
export async function autoPickGate({ pick, difficulty, floor, force = false, marginMs = RESUME_MARGIN_MS } = {}) {
  try {
    return { ok: true, picked: await pick() };
  } catch (e) {
    if (force || e?.code !== "no-eligible-candidate" || !e.details?.belowFloor?.length) throw e;
    const blockedBy = e.details.belowFloor;
    const expectedStartAt = earliestResetStartAt(blockedBy, { marginMs });
    const named = floor === undefined ? e.details.floor : floor;
    const reason = buildAutoHoldReason({ difficulty, floor: named, blockedBy, expectedStartAt });
    return { hold: { reason, blockedBy, expectedStartAt, floor: named } };
  }
}
