import { minutesSettingMs } from "../env.js";
import { isShellThreadSettled } from "../shell-thread.js";
import { helperBlock, helperRequestOf } from "./helpers.js";
import { APPROVAL_STATUS, IDLE_UNSETTLED_STATUS, QUESTION_STATUS, STALLED_STATUS } from "./statuses.js";
import { BUSY_RUN_STATUSES, isBusy, TERMINAL_RUN_STATUSES } from "./run-status.js";

/**
 * A thread's notifiable state, derived from its shell thread: the hold-time config (the stall window, the monitor cap),
 * the holds for pending work, and deriveNotifyState. Pure; the watcher core's planner (lib/watcher/core/planning.js)
 * decides what of it to send.
 *
 * Input is the T3 shell thread (OrchestrationV2ThreadShell, pingdotgg/t3code
 * packages/contracts/src/orchestrationV2.ts): `status` is the latest run's status
 * ("idle" when the thread has no run), `latestRunId`, `latestRunStartedAt` (null for a run that never
 * started), `latestRunCompletedAt`, `activeRunId` (the run going now, which may be an earlier one than
 * the latest), `pendingRuntimeRequest` ({ id, kind, createdAt } | null).
 */

/**
 * A bot's thread idle and unsettled this long is flagged (once) so it gets settled or followed up, when its latest
 * turn's end never reached the bot (see deriveNotifyState's `latestRunTold`).
 */
export const IDLE_UNSETTLED_MS = 24 * 60 * 60 * 1000;

/** Default stall window: a held completion with no activity this long wakes the bot anyway. */
export const DEFAULT_STALL_MS = 20 * 60_000;
const STALL_MIN_MINUTES = 1;
const STALL_MAX_MINUTES = 24 * 60;

/**
 * The stall window in ms: `GROKBOT_DISPATCHER_STALL_MINUTES` (env) wins over `stallMinutes` in notify.json, else
 * DEFAULT_STALL_MS. Clamped to 1 minute … 24 hours; anything unusable (0, negative, text) means the
 * default, so the window can't be switched off.
 */
export function resolveStallMs({ env = {}, config } = {}) {
  return minutesSettingMs("STALL_MINUTES", config?.stallMinutes, env, { minMinutes: STALL_MIN_MINUTES, maxMinutes: STALL_MAX_MINUTES, defaultMs: DEFAULT_STALL_MS });
}

/** Default cap on holding a wake for watches alone (`monitor` work, e.g. a pull-request watch, which can last indefinitely). */
const DEFAULT_MONITOR_HOLD_MS = 10 * 60_000;

/**
 * The monitor cap in ms: `GROKBOT_DISPATCHER_MONITOR_HOLD_MINUTES` (env) wins over `monitorHoldMinutes` in notify.json,
 * else DEFAULT_MONITOR_HOLD_MS. Clamped to 1 minute … 24 hours; anything unusable means the default.
 */
export function resolveMonitorHoldMs({ env = {}, config } = {}) {
  return minutesSettingMs("MONITOR_HOLD_MINUTES", config?.monitorHoldMinutes, env, { minMinutes: STALL_MIN_MINUTES, maxMinutes: STALL_MAX_MINUTES, defaultMs: DEFAULT_MONITOR_HOLD_MS });
}

/**
 * Pending work is what the backend says a thread has handed off and still waits on (`events.pendingWork`,
 * lib/backend/index.js): [{ id, kind, awaited, progress?, description? }], kind "subagent" | "command" | "monitor" | "task".
 * Awaited work holds the thread's wake: when it ends, the backend starts a new run of the thread (a delegated
 * task's result, a background command the agent waits on, a pull-request update), and that run's end is the
 * real wake. A turn that ends with such work out shows `status: "completed"` plus the entry, until the work
 * ends and the thread goes back to running. Work that is not awaited holds nothing.
 */
export const awaitedWork = (pending) => (Array.isArray(pending) ? pending.filter((w) => w?.awaited) : []);

/**
 * The pending work that holds the thread's wake now: the awaited work, except that watches alone (`monitor`,
 * which can last indefinitely) hold a finished turn only for `monitorHoldMs` (default DEFAULT_MONITOR_HOLD_MS)
 * from the turn's end (stallSinceMs without later activity: other work ending next to the watch doesn't start the
 * cap over). Once that has passed the turn's end goes out as usual, saying what is still pending. A follow-up
 * queued behind them stays held (it has no end to send; its stall window wakes the bot, see heldState).
 * @param {object} shellThread
 * @param {object[]} pending the thread's pending work
 * @param {number} nowMs
 * @param {{ monitorHoldMs?: number, activitySinceMs?: number, heldSinceMs?: number }} [options]
 */
export function holdingWork(shellThread, pending, nowMs = Date.now(), options = {}) {
  const held = awaitedWork(pending);
  if (!held.length || shellThread?.status === "queued") return held;
  if (!holdsForMonitorCap(held)) return held;
  const cap = Number.isFinite(options.monitorHoldMs) && options.monitorHoldMs > 0 ? options.monitorHoldMs : DEFAULT_MONITOR_HOLD_MS;
  const since = monitorCapSinceMs(shellThread, options, nowMs);
  return Number.isFinite(since) && nowMs - since < cap ? held : [];
}

/**
 * Every piece of held work is a watch (`monitor`, not `progress`): the monitor cap, not the stall window, bounds a finished
 * turn's hold. A monitor that wakes the agent as it reports (`progress: true`, e.g. one on a test run's output) is work in
 * progress: the turn resumes with its next line, so it is held like a command, until the thread is quiet for the stall window.
 */
export const isMonitorOnly = (holding) => Array.isArray(holding) && holding.length > 0 && holding.every((w) => w?.kind === "monitor" && !w.progress);

/**
 * Background commands the agent did not explicitly wait on: held only while its latest message does not read as a
 * finished result (pending-work.js). Like watches alone, they are capped at `monitorHoldMs`, not stalled.
 */
export const isCommandCapOnly = (holding) =>
  Array.isArray(holding) && holding.length > 0 && holding.every((w) => w?.kind === "command" && w.capOnly === true);

/** A finished turn held only by capped work (watches alone, or leftover servers without an explicit wait). */
export const holdsForMonitorCap = (holding) => isMonitorOnly(holding) || isCommandCapOnly(holding);

/** When a watch's cap starts: the turn's end (or when the hold was first seen, for a thread without timestamps). */
export const monitorCapSinceMs = (shellThread, options, nowMs) => stallSinceMs(shellThread, { heldSinceMs: options?.heldSinceMs }, nowMs);

/** Work that holds the wake is pending (`holding`: holdingWork's list). */
export const hasPendingHold = (holding) => Array.isArray(holding) && holding.length > 0;

/** A follow-up queued behind held work, with nothing running: neither busy nor done. */
function isQueuedBehindWork(shellThread, holding) {
  return shellThread?.status === "queued" && shellThread.activeRunId == null && hasPendingHold(holding);
}

/**
 * The thread's wake is being held for pending work (`holding`: holdingWork's list), with nothing running:
 * its latest run completed, a follow-up is queued behind the work, or the latest run is a follow-up stopped
 * before it started (isUnstartedEnd: no turn of its own, so the turn before it is the one held).
 */
export function isHeldForPendingWork(shellThread, holding) {
  if (!shellThread?.latestRunId || !hasPendingHold(holding)) return false;
  return shellThread.status === "completed" || isQueuedBehindWork(shellThread, holding) || isUnstartedEnd(shellThread);
}

/** Last time the thread did something: its latest run (or creation when it never ran). */
function lastActivityMs(shellThread) {
  for (const v of [shellThread.latestRunCompletedAt, shellThread.latestRunStartedAt, shellThread.latestRunRequestedAt, shellThread.createdAt]) {
    const t = Date.parse(toIso(v) ?? "");
    if (Number.isFinite(t)) return t;
  }
  return NaN;
}

/**
 * Derive the notifiable state of a shell thread.
 * @param {object} shellThread
 * @param {number} [nowMs]
 * @param {{ pendingWork?: object[], ignoreHold?: boolean, stallMs?: number, monitorHoldMs?: number, activitySinceMs?: number, heldSinceMs?: number, waitUntilMs?: number, latestRunTold?: boolean | (() => boolean), threads?: Map<string, object> }} [options]
 *   `threads`: the shell threads by id, for the requests the thread's delegated helpers wait on (lib/wake/helpers.js):
 *   with none of its own, the oldest of those is the thread's state, keyed by its request id like its own, with the
 *   helper in `helper` (helperBlock); left out, only the thread's own requests count.
 *   `pendingWork`: the thread's pending work (the backend's `events.pendingWork`; left out: none). `ignoreHold`:
 *   report a completed run even while work holds it (a handback records the state it resumes from). `stallMs`:
 *   how long a held completion may show no activity before it is reported as `stalled` (default
 *   DEFAULT_STALL_MS). `monitorHoldMs`: how long watches alone hold it (see holdingWork). `activitySinceMs`:
 *   later activity the caller saw (the pending work changed), which restarts the stall window. `heldSinceMs`:
 *   when the caller first saw the hold, counted from only when the thread has no timestamps. `waitUntilMs`: when the
 *   thread expects to resume from a deliberate wait (a timed sleep, a pause, an account reset; lib/watcher/core/waits.js):
 *   its stall window counts from then, so no stall is due while it waits. `latestRunTold`: the
 *   bot was told that the latest run ended (its wake was delivered, or its `--wait` returned it; a function is asked
 *   only when the reminder would be due): no idle reminder
 *   then, however long the thread sits, since the bot already has that turn and waking it again costs it a turn of
 *   its own. A question or approval waiting has its own wake (and re-sends), so the reminder is only ever for a turn
 *   whose end never reached the bot (a delivery given up on, a turn from before the watcher started).
 * @returns {{ status: string, key: string, at: string | null, idleSince?: string, helper?: object } | null} null while
 *   running (a latest run that ended while another still runs included), settled, freshly idle, or
 *   held for pending work for less than the window.
 */
export function deriveNotifyState(shellThread, nowMs = Date.now(), options = {}) {
  if (!shellThread || isShellThreadSettled(shellThread)) return null;
  const helper = shellThread.pendingRuntimeRequest?.id ? null : helperRequestOf(shellThread.id, options.threads);
  const pending = helper?.request ?? shellThread.pendingRuntimeRequest;
  if (pending?.id) {
    const question = pending.kind === "user_input";
    return {
      status: question ? QUESTION_STATUS : APPROVAL_STATUS,
      key: `${question ? "question" : "approval"}:${pending.id}`,
      at: toIso(pending.createdAt),
      ...(helper ? { helper: helperBlock(helper, shellThread.runtimeMode) } : {}),
    };
  }
  const status = shellThread.status;
  const holding = options.ignoreHold ? [] : holdingWork(shellThread, options.pendingWork, nowMs, options);
  // A follow-up queued behind held work, with nothing running: neither busy nor done, so the
  // stall window is all that wakes it (the idle reminder skips queued threads).
  if (isQueuedBehindWork(shellThread, holding)) return heldState(shellThread, holding, nowMs, options);
  const busy = isBusy(shellThread);
  if (!busy && shellThread.archivedAt == null) {
    let last = lastActivityMs(shellThread);
    // A held completion that carries no run time at all: its creation time says nothing about the hold, so
    // the idle reminder counts from when the hold was first seen. Otherwise it would take the place of the
    // stall (and be recorded as baseline), and nothing would ever wake.
    if (
      isHeldForPendingWork(shellThread, holding) &&
      Number.isFinite(options.heldSinceMs) &&
      ![shellThread.latestRunCompletedAt, shellThread.latestRunStartedAt, shellThread.latestRunRequestedAt].some((v) => Number.isFinite(Date.parse(toIso(v) ?? "")))
    ) {
      last = Math.min(options.heldSinceMs, nowMs);
    }
    // Asked only now (a function: it may read files): due, unless the bot has that turn.
    const told = () => (typeof options.latestRunTold === "function" ? options.latestRunTold() : Boolean(options.latestRunTold));
    if (Number.isFinite(last) && nowMs - last > IDLE_UNSETTLED_MS && !told()) {
      return {
        status: IDLE_UNSETTLED_STATUS,
        key: `${IDLE_UNSETTLED_STATUS}:${shellThread.latestRunId ?? "none"}`,
        at: new Date(last + IDLE_UNSETTLED_MS).toISOString(),
      };
    }
  }
  if (TERMINAL_RUN_STATUSES.has(status) && shellThread.latestRunId) {
    // Busy: a run is still going behind the latest one, which ended without it (a follow-up T3 queued, e.g. a
    // delegated task's result, then cancelled before it started because the running turn took the result
    // itself). Not the thread's state: the run still going is its turn, and that run's end is the wake
    // (looked up by snapshot.js once it ends). T3's `activityRunStatus` says so too when the shell has no active run
    // for it (isBusy): the wake waits for that run rather than being planned and dropped as moved on on every pass.
    if (shellThread.activeRunId != null && shellThread.activeRunId !== shellThread.latestRunId) return null;
    if (BUSY_RUN_STATUSES.has(shellThread.activityRunStatus)) return null;
    // Not done yet: the work's end starts the next run, whose end is the real wake. But only for so long: a
    // thread quiet for the stall window wakes the bot anyway (`stalled`). Also for a follow-up stopped before
    // it started while the work is out: no turn of its own, and the turn before it is still waiting.
    if (isHeldForPendingWork(shellThread, holding)) return heldState(shellThread, holding, nowMs, options);
    return {
      status,
      key: `${status}:${shellThread.latestRunId}`,
      at: toIso(shellThread.latestRunCompletedAt),
    };
  }
  return null;
}

/**
 * A held thread's state: `stalled` once the stall window has passed. A finished turn held by watches alone never
 * stalls: their cap (holdingWork) ends the hold. A follow-up queued behind them does.
 */
function heldState(shellThread, holding, nowMs, options) {
  if (holdsForMonitorCap(holding) && shellThread.status !== "queued") return null;
  return stalledState(shellThread, nowMs, options);
}

/** Run-end statuses of a run stopped from outside: one that never started produced no turn of its own. */
export const STOPPED_RUN_STATUSES = new Set(["cancelled", "interrupted"]);

/**
 * The thread's latest run was cancelled (or interrupted) before it ever started, and nothing runs: a queued
 * follow-up stopped unstarted. Never a wake of its own (see planNotifications in lib/watcher/core/planning.js).
 */
export function isUnstartedEnd(shellThread) {
  return (
    Boolean(shellThread?.latestRunId) && STOPPED_RUN_STATUSES.has(shellThread.status) && !shellThread.latestRunStartedAt && !isBusy(shellThread)
  );
}

/**
 * When a held thread's stall window starts: the latest of its last run activity, `activitySinceMs` and `waitUntilMs`
 * (when the thread expects to resume from a deliberate wait, lib/watcher/core/waits.js; may be ahead of now, which keeps
 * the stall from being due before it).
 * The last run time is the thread's newest stamp (completed, else started, else requested); when that
 * is in the future (clock skew, a bad stamp) the window counts from when the caller first saw the hold
 * instead, never from an older stamp (that would put the deadline in the past and send a stall that
 * is not due). A thread with no run time counts from when the hold was first seen, else its creation.
 * NaN when nothing usable is known (the caller then fails open: the stall is due now).
 */
export function stallSinceMs(shellThread, options = {}, nowMs = Date.now()) {
  const parse = (v) => (typeof v === "number" ? v : Date.parse(toIso(v) ?? ""));
  const usable = (v) => {
    const t = parse(v);
    return Number.isFinite(t) && t <= nowMs ? t : NaN;
  };
  const run = [shellThread.latestRunCompletedAt, shellThread.latestRunStartedAt, shellThread.latestRunRequestedAt].map(parse).find(Number.isFinite);
  let base;
  if (Number.isFinite(run)) base = run <= nowMs ? run : usable(options.heldSinceMs);
  else base = [options.heldSinceMs, shellThread.createdAt].map(usable).find(Number.isFinite);
  // A deliberate wait's end (lib/watcher/core/waits.js) may be ahead: the window then starts there, not now.
  const times = [base, options.activitySinceMs === undefined ? NaN : usable(options.activitySinceMs), Number.isFinite(options.waitUntilMs) ? options.waitUntilMs : NaN].filter(Number.isFinite);
  return times.length ? Math.max(...times) : NaN;
}

function stalledState(shellThread, nowMs, options) {
  const stallMs = Number.isFinite(options.stallMs) && options.stallMs > 0 ? options.stallMs : DEFAULT_STALL_MS;
  const found = stallSinceMs(shellThread, options, nowMs);
  const since = Number.isFinite(found) ? found : nowMs - stallMs;
  if (nowMs - since < stallMs) return null;
  // Due a window after a deliberate wait's end, but idle since the thread last did something: what the wake reports.
  const quiet = Number.isFinite(options.waitUntilMs) ? stallSinceMs(shellThread, { ...options, waitUntilMs: undefined }, nowMs) : since;
  return {
    status: STALLED_STATUS,
    key: `${STALLED_STATUS}:${shellThread.latestRunId}`,
    at: new Date(since + stallMs).toISOString(),
    idleSince: new Date(Number.isFinite(quiet) ? Math.min(quiet, since) : since).toISOString(),
  };
}

function toIso(value) {
  if (value == null) return null;
  if (typeof value === "string") return value;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}
