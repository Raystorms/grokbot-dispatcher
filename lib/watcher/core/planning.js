// Over 400 lines: the notify state machine is one set of rules (a thread's state, its holds for pending work, the stall
// window, what to send), which deriveNotifyState and planNotifications read together.
import { envValue } from "../../env.js";
import { redactStrict } from "../../redact.js";
import { awaitingFromShell } from "../../thread-attention.js";
import {
  APPROVAL_STATUS,
  BUSY_RUN_STATUSES,
  IDLE_UNSETTLED_STATUS,
  isBusy,
  isLimitStopped,
  LIMIT_STATUS,
  limitAutoResumeArmed,
  PAUSED_STATUS,
  QUESTION_STATUS,
  STALLED_STATUS,
  TERMINAL_RUN_STATUSES,
  wakeReason,
} from "../../wake/statuses.js";
import { ordinalOf, runOfKey } from "./runs.js";

/**
 * Notify state machine for bot-launched threads.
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
  for (const raw of [envValue("STALL_MINUTES", env), config?.stallMinutes]) {
    if (raw === undefined || raw === null || String(raw).trim() === "") continue;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) continue;
    return Math.round(Math.min(STALL_MAX_MINUTES, Math.max(STALL_MIN_MINUTES, n)) * 60_000);
  }
  return DEFAULT_STALL_MS;
}

/** Same rule as T3: `settledAt` set or an explicit "settled" override. */
export function isShellThreadSettled(shellThread) {
  return Boolean(shellThread) && (shellThread.settledAt != null || shellThread.settledOverride === "settled");
}

/** Default cap on holding a wake for watches alone (`monitor` work, e.g. a pull-request watch, which can last indefinitely). */
export const DEFAULT_MONITOR_HOLD_MS = 10 * 60_000;

/**
 * The monitor cap in ms: `GROKBOT_DISPATCHER_MONITOR_HOLD_MINUTES` (env) wins over `monitorHoldMinutes` in notify.json,
 * else DEFAULT_MONITOR_HOLD_MS. Clamped to 1 minute … 24 hours; anything unusable means the default.
 */
export function resolveMonitorHoldMs({ env = {}, config } = {}) {
  for (const raw of [envValue("MONITOR_HOLD_MINUTES", env), config?.monitorHoldMinutes]) {
    if (raw === undefined || raw === null || String(raw).trim() === "") continue;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) continue;
    return Math.round(Math.min(STALL_MAX_MINUTES, Math.max(STALL_MIN_MINUTES, n)) * 60_000);
  }
  return DEFAULT_MONITOR_HOLD_MS;
}

/**
 * Pending work is what the backend says a thread has handed off and still waits on (`events.pendingWork`,
 * lib/backend/index.js): [{ id, kind, awaited, progress?, description? }], kind "subagent" | "command" | "monitor" | "task".
 * Awaited work holds the thread's wake: when it ends, the backend starts a new run of the thread (a delegated
 * task's result, a background command the agent waits on, a pull-request update), and that run's end is the
 * real wake. A turn that ends with such work out shows `status: "completed"` plus the entry, until the work
 * ends and the thread goes back to running. Work that is not awaited holds nothing (on T3 every entry is awaited, a
 * dev server left running too: lib/backend/t3/pending-work.js; it costs one `stalled`).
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
  if (!held.length || !isMonitorOnly(held) || shellThread?.status === "queued") return held;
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

/** The pending work as a payload lists it (stalled wakes, and an end sent while watches still run). */
export function pendingWorkSummary(pending) {
  return awaitedWork(pending)
    .slice(0, 5)
    .map((w) => {
      const d = typeof w.description === "string" ? redactStrict(w.description.slice(0, 1000).replace(/\s+/g, " ").trim()) : "";
      const description = d.length > TASK_DESCRIPTION_MAX ? `${d.slice(0, TASK_DESCRIPTION_MAX - 1)}…` : d;
      return { kind: w.kind, ...(description ? { description } : {}) };
    });
}

/**
 * `prevKey` already stands for `derivedKey`: an idle reminder for the same run, or a `completed` of the
 * run a `stalled` is about (sent, or absorbed by a handback).
 */
export function isCoveredBy(prevKey, derivedKey) {
  if (isCoveredByIdleReminder(prevKey, derivedKey)) return true;
  return Boolean(prevKey && derivedKey?.startsWith(`${STALLED_STATUS}:`)) && prevKey === `completed:${derivedKey.slice(STALLED_STATUS.length + 1)}`;
}

/**
 * The recorded state `prev` already stands for `derivedKey`: the same key, one it covers (isCoveredBy),
 * or the later run's end it was recorded over (`covers`: a run's completion recorded over a queued
 * follow-up cancelled before it started).
 */
export function recordCovers(prev, derivedKey) {
  if (!prev?.key || !derivedKey) return false;
  return prev.key === derivedKey || isCoveredBy(prev.key, derivedKey) || prev.covers === derivedKey;
}

/**
 * When the user last wrote in the thread, as far as the shell says: T3's `latestUserAuthoredMessageAt` (user-authored
 * messages only) when the shell has the field, else `latestUserMessageAt`. The latter also moves for a run T3 starts by
 * itself through the user role (a background task's result, a monitor's line), whose message the projection never lists
 * as the user's, nor is it anyone writing after a wake (lib/watcher/core/step-in.js, resends.js, messageAfter).
 */
export function userMark(live) {
  if (!live) return "";
  return (live.latestUserAuthoredMessageAt !== undefined ? live.latestUserAuthoredMessageAt : live.latestUserMessageAt) ?? "";
}

/** Last time the thread did something: its latest run (or creation when it never ran). */
export function lastActivityMs(shellThread) {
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
 * @param {{ pendingWork?: object[], ignoreHold?: boolean, stallMs?: number, monitorHoldMs?: number, activitySinceMs?: number, heldSinceMs?: number, waitUntilMs?: number, latestRunTold?: boolean | (() => boolean) }} [options]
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
 * @returns {{ status: string, key: string, at: string | null, idleSince?: string } | null} null while
 *   running (a latest run that ended while another still runs included), settled, freshly idle, or
 *   held for pending work for less than the window.
 */
export function deriveNotifyState(shellThread, nowMs = Date.now(), options = {}) {
  if (!shellThread || isShellThreadSettled(shellThread)) return null;
  const pending = shellThread.pendingRuntimeRequest;
  if (pending?.id) {
    const question = pending.kind === "user_input";
    return {
      status: question ? QUESTION_STATUS : APPROVAL_STATUS,
      key: `${question ? "question" : "approval"}:${pending.id}`,
      at: toIso(pending.createdAt),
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
  if (isMonitorOnly(holding) && shellThread.status !== "queued") return null;
  return stalledState(shellThread, nowMs, options);
}

/** Run-end statuses of a run stopped from outside: one that never started produced no turn of its own. */
export const STOPPED_RUN_STATUSES = new Set(["cancelled", "interrupted"]);

/**
 * The thread's latest run was cancelled (or interrupted) before it ever started, and nothing runs: a queued
 * follow-up stopped unstarted. Never a wake of its own (see planNotifications).
 */
export function isUnstartedEnd(shellThread) {
  return (
    Boolean(shellThread?.latestRunId) && STOPPED_RUN_STATUSES.has(shellThread.status) && !shellThread.latestRunStartedAt && !isBusy(shellThread)
  );
}

/**
 * A recorded state that never told the bot of its turn's end: a delivery given up on, or a completion held
 * (for pending work, or for jobs while a newer run's end was to be the wake).
 */
const UNDECIDED_OUTCOMES = new Set(["failed", "delegated-pending", "jobs-pending"]);

/**
 * `prev` decided the run just before `runId` (its key, or the later end it covers), so an unstarted end of
 * `runId` can be folded into it (`covers`): T3 numbers a thread's runs in order (`…:ordinal:<n>`). False when
 * the ids carry no such number, and for a pause wake (its `covers` is the compaction's end).
 * @param {(runId: string) => number} [runOrdinal] backend-specific run ordering; defaults to T3's trailing-digit extractor.
 */
export function decidedRunBefore(prev, runId, runOrdinal = ordinalOf) {
  const n = runOrdinal(runId);
  if (!prev || !(n > 1) || UNDECIDED_OUTCOMES.has(prev.outcome) || prev.status === PAUSED_STATUS) return false;
  // It already stands for this run or a later one: never moved back.
  if (prev.covers && runOrdinal(runOfKey(prev.covers)) >= n) return false;
  return [prev.key, prev.covers].some((key) => {
    const run = runOfKey(key);
    return run !== null && runOrdinal(run) === n - 1;
  });
}

/**
 * A message was written in the thread after the turn `prev` stands for ended (its wake's `at`, else when it was
 * sent or recorded): with nothing running and the next run cancelled before it started, that run was most
 * likely the bot's own message, queued and then cancelled. Its bot waits on a reply that never comes.
 */
export function messageAfter(shellThread, prev) {
  const wrote = Date.parse(userMark(shellThread));
  const ended = Date.parse(prev?.payload?.at ?? prev?.sentAt ?? prev?.at ?? "");
  return Number.isFinite(wrote) && Number.isFinite(ended) && wrote > ended;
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

/**
 * The idle reminder for run X comes after (and stands in for) run X's terminal state, so going back
 * to that terminal state (e.g. the thread was archived, which stops idle reminders) sends nothing.
 */
export function isCoveredByIdleReminder(prevKey, derivedKey) {
  if (!prevKey?.startsWith(`${IDLE_UNSETTLED_STATUS}:`) || !derivedKey) return false;
  const runId = prevKey.slice(IDLE_UNSETTLED_STATUS.length + 1);
  const sep = derivedKey.indexOf(":");
  const kind = derivedKey.slice(0, sep);
  return (TERMINAL_RUN_STATUSES.has(kind) || kind === STALLED_STATUS) && derivedKey.slice(sep + 1) === runId;
}

function toIso(value) {
  if (value == null) return null;
  if (typeof value === "string") return value;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

const TASK_DESCRIPTION_MAX = 120;
/** A thread title is user text: clip it so the wake body stays bounded. */
const TITLE_MAX = 300;
export function wakeTitle(title) {
  if (typeof title !== "string") return null;
  return title.length > TITLE_MAX ? title.slice(0, TITLE_MAX).replace(/[\uD800-\uDBFF]$/, "") : title;
}

/**
 * Notify payload: ids, status and reason. A stalled wake adds how long the thread has been idle and
 * what it waits on (`pendingWork`, the backend's list for the thread); a completed one sent while watches
 * still run (their cap ended the hold) lists them too. The watcher adds a `result` block (lib/wake/result.js)
 * when it delivers.
 */
export function buildNotifyPayload({ bot, shellThread, derived, nowIso, pendingWork }) {
  // A run stopped by the usage limit is still recorded under its `failed` key, but wakes as `limit`.
  const limit = derived.status === "failed" && derived.key === `failed:${shellThread.latestRunId}` && isLimitStopped(shellThread);
  const status = limit ? LIMIT_STATUS : derived.status;
  const payload = {
    bot,
    threadId: shellThread.id,
    title: wakeTitle(shellThread.title),
    projectId: shellThread.projectId ?? null,
    status,
    reason: wakeReason(status),
    at: derived.at ?? nowIso,
  };
  if (limit) {
    payload.resetAt = typeof shellThread.usageLimitResetAt === "string" ? shellThread.usageLimitResetAt : null;
    payload.autoResume = limitAutoResumeArmed(shellThread);
    // When the thread resumes (T3 sends "Continue where you left off." then); null when it won't.
    payload.resumeAt = payload.autoResume ? payload.resetAt : null;
  }
  if (derived.status === "completed" || derived.status === IDLE_UNSETTLED_STATUS) {
    const awaiting = awaitingFromShell(shellThread);
    if (awaiting) payload.awaiting = awaiting;
  }
  if (derived.status === "completed") {
    const still = pendingWorkSummary(pendingWork);
    if (still.length) payload.pendingTasks = still;
  }
  if (derived.status === STALLED_STATUS) {
    const now = Date.parse(nowIso ?? "");
    const since = Date.parse(derived.idleSince ?? "");
    if (Number.isFinite(now) && Number.isFinite(since)) payload.idleSec = Math.max(0, Math.round((now - since) / 1000));
    payload.idleSince = derived.idleSince ?? null;
    payload.pendingTasks = pendingWorkSummary(pendingWork);
  }
  return payload;
}

/**
 * What a wake is about, for the single-wake rule (see planNotifications): the run (or question,
 * approval) its key names and the status it goes out as, so a `limit` wake differs from a plain
 * `failed` one. A `job-running` key keeps its cap count: one goes out per cap length.
 */
export function wakeId(key, status) {
  const sep = typeof key === "string" ? key.indexOf(":") : -1;
  return `${sep < 0 ? key : key.slice(sep + 1)}|${status}`;
}

/**
 * The fields a `duplicate` record takes from the wake it repeats (see wasWoken): when it went out, its re-sends so
 * far, and `userOnly` for an approval only the user can answer (never re-sent; its payload here has no `approval` block).
 */
export const duplicateOf = ({ sentAt, resends, userOnly }) => ({ sentAt, ...(resends ? { resends } : {}), ...(userOnly ? { userOnly: true } : {}) });

/**
 * Decide what to send.
 * @param {object} input
 * @param {{ bot: string, threadId: string }[]} input.tracked bot-launched threads
 * @param {Map<string, object>} input.liveById shell threads by id
 * @param {{ threads: Record<string, { key: string }> }} input.state persisted last-notified state
 * @param {boolean} input.baseline first run ever: record current states without sending
 * @param {string} [input.notBefore] ISO time the watcher first started; older states are recorded, never sent
 * @param {(bot: string) => boolean} input.isConfigured bot has a webhook
 * @param {string} [input.nowIso]
 * @param {number} [input.stallMs] stall window (see deriveNotifyState)
 * @param {number} [input.monitorHoldMs] how long watches alone hold a wake (see holdingWork)
 * @param {(shellThread: object) => object[]} [input.pendingWork] the thread's pending work (the backend's `events.pendingWork`)
 * @param {(threadId: string) => number | undefined} [input.activitySince] later activity seen per thread
 * @param {(threadId: string) => number | undefined} [input.heldSince] when the hold was first seen per thread
 * @param {(shellThread: object) => number} [input.waitUntil] when the thread expects to resume from a deliberate wait
 *   (lib/watcher/core/waits.js), else NaN
 * @param {(threadId: string) => null | "paused" | "checking"} [input.hold] "paused": the user stepped
 *   in, so states are recorded but not sent; "checking": a new user message is still being
 *   classified, so nothing is decided for that thread yet
 * @param {(threadId: string) => (null | "started" | "unknown")} [input.endPending] a run end of the thread still
 *   to be looked up or sent (snapshot.js hidden runs): "started" when one is known to have started (that end
 *   is the wake for the turn), "unknown" when none is known to have started yet
 * @param {(threadId: string, key: string, status: string) => ({ sentAt: string, resends: number } | null)} [input.woken]
 *   when that wake was sent (see wakeId; by this watcher or an earlier one) and its re-sends so far, else null: one
 *   sent is recorded as `duplicate` with both (so it is still re-sent, on that wake's count, while the bot has not
 *   read the thread since), never sent again. At most one wake per (thread, run, status) ever goes out; only a
 *   re-send (`resend: n`), not planned here, may repeat one.
 * @param {(threadId: string, runId: string) => boolean} [input.told] the bot was told that run ended (see
 *   deriveNotifyState's `latestRunTold`): no idle reminder for it
 * @returns {{ send: { bot, threadId, key, payload }[], record: Record<string, object> }}
 *   `record` entries are written to state immediately (baseline / unconfigured / paused / duplicate /
 *   unstarted, or the record an unstarted cancel is folded into); `send` entries are recorded only after
 *   delivery.
 */
export function planNotifications({ tracked, liveById, state, baseline, notBefore, isConfigured, nowIso, hold, stallMs, monitorHoldMs, pendingWork, activitySince, heldSince, waitUntil, endPending, woken, told, runOrdinal = ordinalOf }) {
  const now = nowIso ?? new Date().toISOString();
  const parsedNow = Date.parse(now);
  const nowMs = Number.isFinite(parsedNow) ? parsedNow : Date.now();
  const send = [];
  const record = {};
  for (const { bot, threadId } of tracked) {
    const live = liveById.get(threadId);
    // Settled threads are no longer tracked (T3 settles a thread when its PR merges).
    if (!live || live.deletedAt || isShellThreadSettled(live)) continue;
    const held = hold?.(threadId) ?? null;
    if (held === "checking") continue;
    const work = pendingWork?.(live) ?? [];
    const derived = deriveNotifyState(live, nowMs, {
      pendingWork: work,
      stallMs,
      monitorHoldMs,
      activitySinceMs: activitySince?.(threadId),
      heldSinceMs: heldSince?.(threadId),
      waitUntilMs: waitUntil?.(live),
      latestRunTold: () => Boolean(told?.(threadId, live.latestRunId)),
    });
    if (!derived) continue;
    const prev = state.threads?.[threadId];
    if (recordCovers(prev, derived.key)) continue;
    // Older than the watcher's first start: record, never send (no first-run flood, even for a
    // thread missing from the first snapshot). On the baseline pass also anything not provably
    // newer, but a state reached after the start (e.g. the launch that started the watcher) sends.
    if (isBefore(derived.at, notBefore) || (baseline && !isAtOrAfter(derived.at, notBefore))) {
      record[threadId] = { bot, key: derived.key, status: derived.status, at: now, outcome: "baseline" };
      continue;
    }
    if (held === "paused") {
      record[threadId] = { bot, key: derived.key, status: derived.status, at: now, outcome: "paused" };
      continue;
    }
    // A queued follow-up cancelled before it started produced no turn: not sent when the turn before it is
    // accounted for. Decided already: that record stands for it too (`covers`), keeping its payload, so it
    // is still re-sent while unread. Its end still to go out: recorded as `unstarted`. Otherwise it is
    // still sent: it is then the only sign the bot gets that that turn ended.
    // A run before it still being looked up whose start isn't known: decided once it is (skipped as unstarted
    // and folded into the record, or its end sent).
    // Decided, but a message was written after that turn ended (messageAfter): the cancelled run was most likely
    // the bot's own message, so it is sent (once, as any wake): a rare extra wake beats a bot left waiting.
    // (A stall of a thread whose latest run is such a stop, held for work, is no run end: sent as any stall.)
    const unstarted = isUnstartedEnd(live) && derived.status !== STALLED_STATUS;
    if (unstarted) {
      const decided = decidedRunBefore(prev, live.latestRunId, runOrdinal);
      if (decided && !messageAfter(live, prev)) {
        record[threadId] = { ...prev, covers: derived.key };
        continue;
      }
      const pending = decided ? null : (endPending?.(threadId) ?? null);
      if (pending === "started") {
        record[threadId] = { bot, key: derived.key, status: derived.status, at: now, outcome: "unstarted", unstarted: true };
        continue;
      }
      if (pending === "unknown") continue;
    }
    if (!isConfigured(bot)) {
      record[threadId] = { bot, key: derived.key, status: derived.status, at: now, outcome: "no-config" };
      continue;
    }
    const payload = buildNotifyPayload({ bot, shellThread: live, derived, nowIso: now, pendingWork: work });
    // A run cancelled (or interrupted) before it ever started: it did nothing, so the bot needn't look for its work.
    if (unstarted) payload.unstarted = true;
    // The state came back after another was recorded over it: the bot already has this wake.
    const sent = woken?.(threadId, derived.key, payload.status);
    if (sent) {
      record[threadId] = { bot, key: derived.key, status: derived.status, at: now, outcome: "duplicate", payload, ...duplicateOf(sent) };
      continue;
    }
    send.push({ bot, threadId, key: derived.key, payload });
  }
  return { send, record };
}

function isBefore(at, cutoff) {
  const a = Date.parse(at ?? "");
  const c = Date.parse(cutoff ?? "");
  return Number.isFinite(a) && Number.isFinite(c) && a < c;
}

function isAtOrAfter(at, cutoff) {
  const a = Date.parse(at ?? "");
  const c = Date.parse(cutoff ?? "");
  return Number.isFinite(a) && Number.isFinite(c) && a >= c;
}
