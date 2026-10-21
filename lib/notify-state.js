import { readFileSync, mkdirSync, existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { botsDir, notifyStatePath } from "./paths.js";
import { writeAtomic } from "./json-store.js";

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
export const QUESTION_STATUS = "question-pending";
export const IDLE_UNSETTLED_STATUS = "idle-unsettled";
/** A bot's thread idle and unsettled this long is flagged (once) so it gets settled or followed up. */
export const IDLE_UNSETTLED_MS = 24 * 60 * 60 * 1000;

const BUSY_RUN_STATUSES = new Set(["preparing", "starting", "running", "waiting", "queued"]);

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
 * @param {{ ignoreDelegatedHold?: boolean }} [options] `ignoreDelegatedHold`: report a completed run even
 *   while a delegated task is pending (a handback records the state it resumes from)
 * @returns {{ status: string, key: string, at: string | null } | null} null while running, settled,
 *   freshly idle, or completed with a delegated task still pending.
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
  const busy = shellThread.activeRunId != null || BUSY_RUN_STATUSES.has(status);
  if (!busy && shellThread.archivedAt == null) {
    const last = lastActivityMs(shellThread);
    if (Number.isFinite(last) && nowMs - last > IDLE_UNSETTLED_MS) {
      return {
        status: IDLE_UNSETTLED_STATUS,
        key: `${IDLE_UNSETTLED_STATUS}:${shellThread.latestRunId ?? "none"}`,
        at: new Date(last + IDLE_UNSETTLED_MS).toISOString(),
      };
    }
  }
  if (TERMINAL_RUN_STATUSES.has(status) && shellThread.latestRunId) {
    // Not done yet: the delegated task's result starts the next run, whose end is the real wake.
    // A task that never ends is covered by the idle reminder above.
    if (status === "completed" && !options.ignoreDelegatedHold && hasDelegatedTaskPending(shellThread)) return null;
    return {
      status,
      key: `${status}:${shellThread.latestRunId}`,
      at: toIso(shellThread.latestRunCompletedAt),
    };
  }
  return null;
}

/**
 * The idle reminder for run X comes after (and stands in for) run X's terminal state, so going back
 * to that terminal state (e.g. the thread was archived, which stops idle reminders) sends nothing.
 */
export function isCoveredByIdleReminder(prevKey, derivedKey) {
  if (!prevKey?.startsWith(`${IDLE_UNSETTLED_STATUS}:`) || !derivedKey) return false;
  const runId = prevKey.slice(IDLE_UNSETTLED_STATUS.length + 1);
  const sep = derivedKey.indexOf(":");
  return TERMINAL_RUN_STATUSES.has(derivedKey.slice(0, sep)) && derivedKey.slice(sep + 1) === runId;
}

function toIso(value) {
  if (value == null) return null;
  if (typeof value === "string") return value;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

/** Notify payload: ids and status only, never thread content. */
export function buildNotifyPayload({ bot, shellThread, derived, nowIso }) {
  return {
    bot,
    threadId: shellThread.id,
    title: shellThread.title ?? null,
    projectId: shellThread.projectId ?? null,
    status: derived.status,
    at: derived.at ?? nowIso,
  };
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
 * @param {(threadId: string) => null | "paused" | "checking"} [input.hold] "paused": the user stepped
 *   in, so states are recorded but not sent; "checking": a new user message is still being
 *   classified, so nothing is decided for that thread yet
 * @returns {{ send: { bot, threadId, key, payload }[], record: Record<string, object> }}
 *   `record` entries are written to state immediately (baseline / unconfigured / paused);
 *   `send` entries are recorded only after delivery.
 */
export function planNotifications({ tracked, liveById, state, baseline, notBefore, isConfigured, nowIso, hold }) {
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
    const derived = deriveNotifyState(live, nowMs);
    if (!derived) continue;
    const prev = state.threads?.[threadId];
    if (prev?.key === derived.key || isCoveredByIdleReminder(prev?.key, derived.key)) continue;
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

/** All bot-launched threads from ~/.t3/bots/<bot>.threads.json; first log wins on duplicates. */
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
      out.push({ bot, threadId: rec.threadId });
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
    return { exists: true, state: { version: 1, createdAt: data.createdAt, threads, userSeen } };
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
