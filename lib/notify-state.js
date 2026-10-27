import { readFileSync, mkdirSync, existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { botsDir, notifyStatePath } from "./paths.js";
import { envValue } from "./env.js";
import { writeAtomic } from "./json-store.js";
import { redactStrict } from "./output.js";
import { awaitingFromShell } from "./thread-attention.js";

export { writeAtomic };

/**
 * Notify state machine for bot-launched threads.
 *
 * Input is the T3 shell thread (OrchestrationV2ThreadShell, pingdotgg/t3code
 * packages/contracts/src/orchestrationV2.ts): `status` is the latest run's status
 * ("idle" when the thread has no run), `latestRunId`, `latestRunCompletedAt`,
 * `pendingRuntimeRequest` ({ id, kind, createdAt } | null).
 */

export const TERMINAL_RUN_STATUSES = new Set([
  "completed",
  "failed",
  "interrupted",
  "cancelled",
  "rolled_back",
]);

export const APPROVAL_STATUS = "approval-pending";
/** A completed run held for a delegated task, with no activity for the stall window: sent anyway. */
export const STALLED_STATUS = "stalled";
export const QUESTION_STATUS = "question-pending";
export const IDLE_UNSETTLED_STATUS = "idle-unsettled";
/** A completed wake held for background jobs that are still running at the cap: sent anyway, marked. */
export const JOB_RUNNING_STATUS = "job-running";
/** A failed run that stopped on the account's usage limit (lib/usage-limit.js): sent as `limit`, keyed as `failed`. */
export const LIMIT_STATUS = "limit";
/** A thread asked to wrap up for low usage, compacted and waiting for the reset (lib/usage-pause.js). */
export const PAUSED_STATUS = "paused-low-usage";
/** A bot's thread idle and unsettled this long is flagged (once) so it gets settled or followed up. */
export const IDLE_UNSETTLED_MS = 24 * 60 * 60 * 1000;

/** Default stall window: a held completion with no activity this long wakes the bot anyway. */
export const DEFAULT_STALL_MS = 20 * 60_000;
const STALL_MIN_MINUTES = 1;
const STALL_MAX_MINUTES = 24 * 60;

const BUSY_RUN_STATUSES = new Set(["preparing", "starting", "running", "waiting", "queued"]);

/**
 * The stall window in ms: `GROKBOT_DISPATCHER_STALL_MINUTES` (env; legacy `T3BOT_STALL_MINUTES`) wins over `stallMinutes` in notify.json, else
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

/**
 * The thread's latest run ended on the account's usage limit: T3 shows it `failed` with
 * `lastErrorClass: "usage_limit"` and `usageLimitResetAt` (see lib/usage-limit.js).
 */
export function isLimitStopped(shellThread) {
  return shellThread?.status === "failed" && shellThread.lastErrorClass === "usage_limit" && Boolean(shellThread.latestRunId);
}

/** T3 will resume this stop on its own: its `limitRecovery` is armed for that run and reset time. */
export function limitAutoResumeArmed(shellThread) {
  const r = shellThread?.limitRecovery;
  return Boolean(r?.autoResume) && r.runId === shellThread.latestRunId && r.resetAt === shellThread.usageLimitResetAt;
}

/**
 * Run `runId` ended on the account's usage limit, read from the thread projection: its `error` turn
 * item has `failure.class: "usage_limit"`. `resetAt` is the failure's (null if none); `autoResume`
 * whether T3's `limitRecovery` is armed for that run and reset time. Else null.
 */
export function runLimitStop(projection, runId) {
  const items = projection?.turnItems ?? [];
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it?.type !== "error" || it.runId !== runId || it.failure?.class !== "usage_limit") continue;
    const resetAt = typeof it.failure.resetAt === "string" ? it.failure.resetAt : null;
    const r = projection?.thread?.limitRecovery;
    return { resetAt, autoResume: Boolean(r?.autoResume) && r.runId === runId && r.resetAt === resetAt };
  }
  return null;
}

/** Same rule as T3: `settledAt` set or an explicit "settled" override. */
export function isShellThreadSettled(shellThread) {
  return Boolean(shellThread) && (shellThread.settledAt != null || shellThread.settledOverride === "settled");
}

/**
 * T3 lists work a thread has handed off in `pendingBackgroundTasks` ({ taskId, kind, childThreadId?,
 * description? }). A `subagent` is a delegated task (T3's delegate_task, or a provider's own subagent):
 * when it ends, T3 starts a new run of this thread to hand over the result. Observed live: a turn that
 * ends with a delegated task running shows `status: "completed"` plus a `subagent` entry, until the
 * child ends and the thread goes back to running. `command`s end silently, and `monitor`s (pull
 * request watches) can last indefinitely, so neither holds a wake.
 */
export function hasDelegatedTaskPending(shellThread) {
  const tasks = shellThread?.pendingBackgroundTasks;
  return Array.isArray(tasks) && tasks.some((t) => t?.kind === "subagent");
}

function isQueuedBehindTask(shellThread) {
  return shellThread?.status === "queued" && shellThread.activeRunId == null && hasDelegatedTaskPending(shellThread);
}

/** The thread's wake is being held for a delegated task (completed or queued, nothing running). */
export function isHeldForDelegatedTask(shellThread) {
  return Boolean(shellThread?.latestRunId) && (isQueuedBehindTask(shellThread) || (shellThread.status === "completed" && hasDelegatedTaskPending(shellThread)));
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
 * @param {{ ignoreDelegatedHold?: boolean, stallMs?: number, activitySinceMs?: number }} [options]
 *   `ignoreDelegatedHold`: report a completed run even while a delegated task is pending (a handback
 *   records the state it resumes from). `stallMs`: how long a held completion may show no activity
 *   before it is reported as `stalled` (default DEFAULT_STALL_MS). `activitySinceMs`: later activity the
 *   caller saw (the pending task list changed), which restarts the stall window. `heldSinceMs`: when the
 *   caller first saw the hold, counted from only when the thread has no timestamps.
 * @returns {{ status: string, key: string, at: string | null, idleSince?: string } | null} null while
 *   running, settled, freshly idle, or completed with a delegated task pending for less than the window.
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
  // A follow-up queued behind a delegated task, with nothing running: neither busy nor done, so the
  // stall window is all that wakes it (the idle reminder skips queued threads).
  if (!options.ignoreDelegatedHold && isQueuedBehindTask(shellThread)) return stalledState(shellThread, nowMs, options);
  const busy = shellThread.activeRunId != null || BUSY_RUN_STATUSES.has(status);
  if (!busy && shellThread.archivedAt == null) {
    let last = lastActivityMs(shellThread);
    // A completion held for a delegated task that carries no run time at all: its creation time says
    // nothing about the hold, so the idle reminder counts from when the hold was first seen. Otherwise
    // it would take the place of the stall (and be recorded as baseline), and nothing would ever wake.
    if (
      status === "completed" &&
      !options.ignoreDelegatedHold &&
      hasDelegatedTaskPending(shellThread) &&
      Number.isFinite(options.heldSinceMs) &&
      ![shellThread.latestRunCompletedAt, shellThread.latestRunStartedAt, shellThread.latestRunRequestedAt].some((v) => Number.isFinite(Date.parse(toIso(v) ?? "")))
    ) {
      last = Math.min(options.heldSinceMs, nowMs);
    }
    if (Number.isFinite(last) && nowMs - last > IDLE_UNSETTLED_MS) {
      return {
        status: IDLE_UNSETTLED_STATUS,
        key: `${IDLE_UNSETTLED_STATUS}:${shellThread.latestRunId ?? "none"}`,
        at: new Date(last + IDLE_UNSETTLED_MS).toISOString(),
      };
    }
  }
  if (TERMINAL_RUN_STATUSES.has(status) && shellThread.latestRunId) {
    // Not done yet: the delegated task's result starts the next run, whose end is the real wake. But
    // only for so long: a thread quiet for the stall window wakes the bot anyway (`stalled`).
    if (status === "completed" && !options.ignoreDelegatedHold && hasDelegatedTaskPending(shellThread)) {
      return stalledState(shellThread, nowMs, options);
    }
    return {
      status,
      key: `${status}:${shellThread.latestRunId}`,
      at: toIso(shellThread.latestRunCompletedAt),
    };
  }
  return null;
}

/**
 * When a held thread's stall window starts: the later of its last run activity and `activitySinceMs`.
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
  const times = [base, options.activitySinceMs === undefined ? NaN : usable(options.activitySinceMs)].filter(Number.isFinite);
  return times.length ? Math.max(...times) : NaN;
}

function stalledState(shellThread, nowMs, options) {
  const stallMs = Number.isFinite(options.stallMs) && options.stallMs > 0 ? options.stallMs : DEFAULT_STALL_MS;
  const found = stallSinceMs(shellThread, options, nowMs);
  const since = Number.isFinite(found) ? found : nowMs - stallMs;
  if (nowMs - since < stallMs) return null;
  return {
    status: STALLED_STATUS,
    key: `${STALLED_STATUS}:${shellThread.latestRunId}`,
    at: new Date(since + stallMs).toISOString(),
    idleSince: new Date(since).toISOString(),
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

/** Coarse wake reason by status, for routing: `error` covers a failed end. */
const WAKE_REASONS = {
  completed: "completed",
  [STALLED_STATUS]: "stalled",
  failed: "error",
  interrupted: "interrupted",
  cancelled: "interrupted",
  rolled_back: "rolled-back",
  [QUESTION_STATUS]: "question",
  [APPROVAL_STATUS]: "approval",
  [IDLE_UNSETTLED_STATUS]: "idle",
  [JOB_RUNNING_STATUS]: "job-running",
  [LIMIT_STATUS]: "limit",
  [PAUSED_STATUS]: "paused-low-usage",
};

export function wakeReason(status) {
  return WAKE_REASONS[status] ?? String(status);
}

const TASK_DESCRIPTION_MAX = 120;
/** A thread title is user text: cut, so the wake body stays bounded. */
const TITLE_MAX = 300;
const clipTitle = (title) => (title.length > TITLE_MAX ? title.slice(0, TITLE_MAX).replace(/[\uD800-\uDBFF]$/, "") : title);

/** The delegated tasks a stalled wake is waiting on: kind and a short description only. */
export function pendingTaskSummary(shellThread) {
  return (shellThread?.pendingBackgroundTasks ?? [])
    .filter((t) => t?.kind === "subagent")
    .slice(0, 5)
    .map((t) => {
      const d = typeof t.description === "string" ? redactStrict(t.description.slice(0, 1000).replace(/\s+/g, " ").trim()) : "";
      const description = d.length > TASK_DESCRIPTION_MAX ? `${d.slice(0, TASK_DESCRIPTION_MAX - 1)}…` : d;
      return { kind: t.kind, ...(description ? { description } : {}) };
    });
}

/**
 * Notify payload: ids, status and reason. A stalled wake adds how long the thread has been idle and
 * what it waits on. The watcher adds a `result` block (lib/wake-result.js) when it delivers.
 */
export function buildNotifyPayload({ bot, shellThread, derived, nowIso }) {
  // A run stopped by the usage limit is still recorded under its `failed` key, but wakes as `limit`.
  const limit = derived.status === "failed" && derived.key === `failed:${shellThread.latestRunId}` && isLimitStopped(shellThread);
  const status = limit ? LIMIT_STATUS : derived.status;
  const payload = {
    bot,
    threadId: shellThread.id,
    title: typeof shellThread.title === "string" ? clipTitle(shellThread.title) : null,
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
  if (derived.status === STALLED_STATUS) {
    const now = Date.parse(nowIso ?? "");
    const since = Date.parse(derived.idleSince ?? "");
    if (Number.isFinite(now) && Number.isFinite(since)) payload.idleSec = Math.max(0, Math.round((now - since) / 1000));
    payload.idleSince = derived.idleSince ?? null;
    payload.pendingTasks = pendingTaskSummary(shellThread);
  }
  return payload;
}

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
 * @param {(threadId: string) => number | undefined} [input.activitySince] later activity seen per thread
 * @param {(threadId: string) => number | undefined} [input.heldSince] when the hold was first seen per thread
 * @param {(threadId: string) => null | "paused" | "checking"} [input.hold] "paused": the user stepped
 *   in, so states are recorded but not sent; "checking": a new user message is still being
 *   classified, so nothing is decided for that thread yet
 * @returns {{ send: { bot, threadId, key, payload }[], record: Record<string, object> }}
 *   `record` entries are written to state immediately (baseline / unconfigured / paused);
 *   `send` entries are recorded only after delivery.
 */
export function planNotifications({ tracked, liveById, state, baseline, notBefore, isConfigured, nowIso, hold, stallMs, activitySince, heldSince }) {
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
    const derived = deriveNotifyState(live, nowMs, { stallMs, activitySinceMs: activitySince?.(threadId), heldSinceMs: heldSince?.(threadId) });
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
    if (!isConfigured(bot)) {
      record[threadId] = { bot, key: derived.key, status: derived.status, at: now, outcome: "no-config" };
      continue;
    }
    send.push({
      bot,
      threadId,
      key: derived.key,
      payload: buildNotifyPayload({ bot, shellThread: live, derived, nowIso: now }),
    });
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

/** All bot-launched threads from ~/.grokbot-dispatcher/<bot>.threads.json; first log wins on duplicates. */
export function readTrackedThreads(deps = {}) {
  const dir = deps.botsDir ?? botsDir();
  if (!existsSync(dir)) return [];
  const seen = new Set();
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith(".threads.json")) continue;
    const bot = name.slice(0, -".threads.json".length);
    let threads = [];
    try {
      const data = JSON.parse(readFileSync(path.join(dir, name), "utf8"));
      threads = Array.isArray(data.threads) ? data.threads : [];
    } catch {
      continue;
    }
    for (const rec of threads) {
      if (!rec?.threadId || seen.has(rec.threadId)) continue;
      seen.add(rec.threadId);
      // `pauseAt` (launch --pause-at): the thread's own low-usage threshold, null = off (lib/usage-pause.js).
      out.push({ bot, threadId: rec.threadId, ...(Object.prototype.hasOwnProperty.call(rec, "pauseAt") ? { pauseAt: rec.pauseAt } : {}) });
    }
  }
  return out;
}

export function readNotifyState(deps = {}) {
  const file = deps.stateFile ?? notifyStatePath();
  if (!existsSync(file)) return { exists: false, state: { version: 1, threads: {} } };
  try {
    const data = JSON.parse(readFileSync(file, "utf8"));
    const threads = data && typeof data.threads === "object" && data.threads ? data.threads : {};
    // userSeen: threadId -> latestUserMessageAt already classified (takeover detection).
    const userSeen = data && typeof data.userSeen === "object" && data.userSeen ? data.userSeen : {};
    // holdSeen: threadId -> { runId, at } when a hold for a delegated task was first seen (stall window).
    const holdSeen = data && typeof data.holdSeen === "object" && data.holdSeen ? data.holdSeen : {};
    // jobHolds: threadId -> completed wake held for background jobs (lib/worktree-jobs.js).
    const jobHolds = data && typeof data.jobHolds === "object" && data.jobHolds ? data.jobHolds : {};
    // lastSeenAt: when the watcher last heard from T3; a restart sends a final wake for what ended after it.
    const lastSeenAt = typeof data?.lastSeenAt === "string" ? data.lastSeenAt : undefined;
    // finalWatch: threadIds still owed a final wake by a watcher that stopped before sending it.
    const finalWatch = Array.isArray(data?.finalWatch) ? data.finalWatch.filter((id) => typeof id === "string") : undefined;
    // hiddenRuns: threadId -> runIds whose end is still to be looked up (a run superseded while in flight).
    const hiddenRuns = {};
    if (data && typeof data.hiddenRuns === "object" && data.hiddenRuns && !Array.isArray(data.hiddenRuns)) {
      for (const [threadId, runs] of Object.entries(data.hiddenRuns)) {
        const ids = Array.isArray(runs) ? runs.filter((id) => typeof id === "string") : [];
        if (ids.length) hiddenRuns[threadId] = ids;
      }
    }
    // busyRuns: threadId -> the latest run last seen busy (its end is looked up if a newer run replaced it).
    const busyRuns = {};
    if (data && typeof data.busyRuns === "object" && data.busyRuns && !Array.isArray(data.busyRuns)) {
      for (const [threadId, runId] of Object.entries(data.busyRuns)) if (typeof runId === "string" && runId) busyRuns[threadId] = runId;
    }
    // pauses: threadId -> low-usage pause under way; pauseAsked: threadId -> run last asked to pause (lib/usage-pause.js).
    const obj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
    const pauses = {};
    for (const [threadId, p] of Object.entries(obj(data?.pauses))) if (p && typeof p === "object" && typeof p.bot === "string" && typeof p.phase === "string") pauses[threadId] = p;
    const pauseAsked = {};
    for (const [threadId, runId] of Object.entries(obj(data?.pauseAsked))) if (typeof runId === "string") pauseAsked[threadId] = runId;
    // limitArms: threadId -> the limit auto-resume decided for its run (lib/watcher-core.js).
    const limitArms = {};
    for (const [threadId, a] of Object.entries(obj(data?.limitArms))) if (a && typeof a === "object" && typeof a.runId === "string") limitArms[threadId] = a;
    return {
      exists: true,
      state: {
        version: 1, createdAt: data.createdAt, lastSeenAt, threads, userSeen, holdSeen, jobHolds,
        ...(finalWatch?.length ? { finalWatch } : {}),
        ...(Object.keys(hiddenRuns).length ? { hiddenRuns } : {}),
        ...(Object.keys(busyRuns).length ? { busyRuns } : {}),
        pauses,
        pauseAsked,
        ...(Object.keys(limitArms).length ? { limitArms } : {}),
      },
    };
  } catch {
    // Corrupt file: keep catching up, but only states newer than its last write (no replay flood).
    let createdAt;
    try {
      createdAt = statSync(file).mtime.toISOString();
    } catch {
      createdAt = new Date().toISOString();
    }
    return { exists: true, state: { version: 1, createdAt, threads: {} } };
  }
}

export function writeNotifyState(state, deps = {}) {
  const file = deps.stateFile ?? notifyStatePath();
  mkdirSync(path.dirname(file), { recursive: true });
  writeAtomic(file, `${JSON.stringify(state, null, 2)}\n`);
}
