import { redactStrict } from "../redact.js";
import { awaitingFromShell } from "../thread-attention.js";
import { awaitedWork } from "./derive.js";
import { IDLE_UNSETTLED_STATUS, LIMIT_STATUS, STALLED_STATUS, wakeReason } from "./statuses.js";
import { isLimitStopped, limitAutoResumeArmed } from "./run-status.js";

/**
 * A thread's wake payload, built from its derived state (lib/wake/derive.js), and the wake id the single-wake rule
 * goes by. Pure.
 */

const TASK_DESCRIPTION_MAX = 120;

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
  // A request a delegated helper of the thread waits on (lib/wake/helpers.js): which helper, and its runtime mode.
  if (derived.helper) payload.helper = derived.helper;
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
 * What a wake is about, for the single-wake rule (see planNotifications in lib/watcher/core/planning.js): the run
 * (or question, approval) its key names and the status it goes out as, so a `limit` wake differs from a plain
 * `failed` one. A `job-running` key keeps its cap count: one goes out per cap length.
 */
export function wakeId(key, status) {
  const sep = typeof key === "string" ? key.indexOf(":") : -1;
  return `${sep < 0 ? key : key.slice(sep + 1)}|${status}`;
}
