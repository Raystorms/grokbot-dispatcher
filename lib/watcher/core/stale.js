import { STOPPABLE_STATUSES, stoppedOnPurpose } from "./wake-blocks.js";
import { isShellThreadSettled } from "../../shell-thread.js";
import { userMark } from "./planning.js";
import { APPROVAL_STATUS, IDLE_UNSETTLED_STATUS, JOB_RUNNING_STATUS, QUESTION_STATUS } from "../../wake/statuses.js";
import { isBusy } from "../../wake/run-status.js";
import { runOfKey } from "./runs.js";

/** The wakes `dropAfterStop` drops: a finished turn's, never a failure, stall, question or approval. */
const AFTER_STOP_STATUSES = new Set(["completed", JOB_RUNNING_STATUS, IDLE_UNSETTLED_STATUS]);

/** A wake dropped because it went stale (staleReason): recorded with this outcome, which counts as told. */
export const STALE_DROPPED = "dropped-stale";

/**
 * Why a wake about to go out is stale, else null: the thread was stopped or settled by its bot (the thread store's
 * `botStoppedAt` / `botSettledAt`, in `mark`), or archived (the backend's `archivedAt`), at or after the moment the wake
 * is about (its payload's `at`: a run's end, a question's or approval's request, a stall coming due), so the bot has
 * moved on from it (`stopped-after`, `settled-after`, `archived-after`); or the run it is about is one the bot's own
 * stop or settle ended (`stopped-on-purpose`, wake-blocks.js stoppedOnPurpose): its end is what the bot asked for.
 * Such a wake is dropped, never sent (gates/stale-thread.js). A wake whose moment is unknown is never stale (when in doubt the
 * wake goes out); neither is one the core doesn't plan (`auth-failing`, `merge-result`). Pure.
 *
 * `opts.afterStop` (the bot's wake policy `dropAfterStop`, lib/wake/policy.js): while the bot's stop stands (the mark is
 * there: a `send`, `unsettle` or `unarchive` takes it off), a finished turn's wake (`completed`, `job-running`,
 * `idle-unsettled`) is stale whatever moment it is about (`stopped-thread`): a run after the stop is none the bot started
 * (a background task's result, a follow-up the stop didn't hold), and the bot is done with the thread. Never a failure,
 * stall, question or approval, nor once someone wrote in the thread after the stop (the user stepped in). The stop
 * counts once the thread shows no run going any more (a stop that failed leaves it going, and puts the mark back).
 *
 * The bot's marks are written before its command reaches the backend, and taken back when it fails, so a mark alone
 * proves nothing yet: a settle counts only once the thread shows settled, and a stop is never what drops a question or
 * approval (a stop that worked ends the request, and the wake is dropped as gone: gates/request-gone.js; one that
 * failed leaves it waiting, and its wake must still go out).
 * @param {{ key: string, payload: object }} item
 * @param {object | undefined} live the thread as the watcher sees it now
 * @param {{ settledAt?: string, stoppedAt?: string, afterStop?: boolean } | undefined} mark the bot's own stop and settle
 *   marks (`afterStop`: the bot's `dropAfterStop`, set with the mark by evaluate.js)
 * @param {{ afterStop?: boolean }} [opts] overrides the mark's `afterStop`
 * @returns {"stopped-after" | "settled-after" | "archived-after" | "stopped-on-purpose" | "stopped-thread" | null}
 */
export function staleReason(item, live, mark, opts = {}) {
  const payload = item?.payload;
  if (!payload || !live) return null;
  // A settle counts once the thread shows it (see above).
  const marks = { stoppedAt: mark?.stoppedAt, settledAt: isShellThreadSettled(live) ? mark?.settledAt : undefined };
  const eventMs = Date.parse(payload.at ?? "");
  if (Number.isFinite(eventMs)) {
    const after = (iso) => {
      const ms = Date.parse(iso ?? "");
      return Number.isFinite(ms) && ms >= eventMs;
    };
    const request = payload.status === APPROVAL_STATUS || payload.status === QUESTION_STATUS;
    if (!request && after(marks.stoppedAt)) return "stopped-after";
    if (after(marks.settledAt)) return "settled-after";
    // A CLI session only gone from its CLI shows `archivedAt` as when it went (lib/sessions/session-feed.js): no archive.
    if (after(live.archivedAt) && live.archivedAt !== live.goneAt) return "archived-after";
  }
  const runId = runOfKey(item.key);
  if (stoppedOnPurpose(payload, live, marks, runId).stoppedOnPurpose) return "stopped-on-purpose";
  const stopMs = Date.parse(marks.stoppedAt ?? "");
  if ((opts.afterStop ?? mark?.afterStop) && Number.isFinite(stopMs) && !isBusy(live) && AFTER_STOP_STATUSES.has(payload.status)) {
    const wroteMs = Date.parse(userMark(live));
    if (!(Number.isFinite(wroteMs) && wroteMs > stopMs)) return "stopped-thread";
  }
  // An earlier run's end, found behind a newer run (its start known: `runStartedAt`): the same, from its own times.
  if (runId && runId !== live.latestRunId && item.runStartedAt && STOPPABLE_STATUSES.has(payload.status)) {
    const started = Date.parse(item.runStartedAt);
    const ended = Date.parse(payload.at ?? "");
    const during = (iso) => {
      const ms = Date.parse(iso ?? "");
      return Number.isFinite(ms) && ms >= started && ms <= ended;
    };
    if (Number.isFinite(started) && Number.isFinite(ended) && (during(marks.stoppedAt) || during(marks.settledAt))) return "stopped-on-purpose";
  }
  return null;
}
