import { isShellThreadSettled } from "../../shell-thread.js";
import { deriveNotifyState, isUnstartedEnd } from "../../wake/derive.js";
import { buildNotifyPayload } from "../../wake/payload.js";
import { APPROVAL_STATUS, IDLE_UNSETTLED_STATUS, PAUSED_STATUS, QUESTION_STATUS, STALLED_STATUS } from "../../wake/statuses.js";
import { TERMINAL_RUN_STATUSES } from "../../wake/run-status.js";
import { ordinalOf, runOfKey } from "./runs.js";

/**
 * The planner for bot-launched threads: what to send or record for each tracked thread's derived state
 * (lib/wake/derive.js), against what was recorded for it before.
 */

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

/**
 * A user-authored follow-up started a new run while a capped command hold still listed the same background servers:
 * the held completion must go out now, not wait to fold into the later turn's wake (unlike a command or subagent
 * result resuming the thread, which sets `latestRunBackgroundWake`).
 */
export function userSupersededCommandCapHold(shellThread, heldRunEndedAt) {
  if (!shellThread || shellThread.latestRunBackgroundWake === true || shellThread.status !== "running") return false;
  const ended = Date.parse(heldRunEndedAt ?? shellThread.latestRunCompletedAt ?? "");
  const wrote = Date.parse(userMark(shellThread));
  return Number.isFinite(wrote) && Number.isFinite(ended) && wrote > ended;
}

/**
 * A recorded state that never told the bot of its turn's end: a delivery given up on, or a completion held
 * (for pending work, or for jobs while a newer run's end was to be the wake).
 */
const UNDECIDED_OUTCOMES = new Set(["failed", "delegated-pending", "jobs-pending", "cap-held"]);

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

/**
 * The fields a `duplicate` record takes from the wake it repeats (see wasWoken): when it went out, its re-sends so
 * far, and `userOnly` for an approval only the user can answer (never re-sent; its payload here has no `approval` block).
 */
export const duplicateOf = ({ sentAt, resends, userOnly }) => ({ sentAt, ...(resends ? { resends } : {}), ...(userOnly ? { userOnly: true } : {}) });

/**
 * Decide what to send.
 * @param {object} input
 * @param {{ bot: string, threadId: string, claimedAt?: string }[]} input.tracked the bots' threads
 * @param {Map<string, object>} input.liveById shell threads by id
 * @param {{ threads: Record<string, { key: string }> }} input.state persisted last-notified state
 * @param {boolean} input.baseline first run ever: record current states without sending
 * @param {string} [input.notBefore] ISO time the watcher first started; older states are recorded, never sent
 * @param {(bot: string) => boolean} input.isConfigured bot has a webhook
 * @param {string} [input.nowIso]
 * @param {number} [input.stallMs] stall window (see deriveNotifyState, lib/wake/derive.js)
 * @param {number} [input.monitorHoldMs] how long watches alone hold a wake (see holdingWork, lib/wake/derive.js)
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
 *   when that wake was sent (see wakeId, lib/wake/payload.js; by this watcher or an earlier one) and its re-sends so far, else null: one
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
  for (const { bot, threadId, claimedAt } of tracked) {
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
      // A request one of its delegated helpers waits on is the thread's too (lib/wake/helpers.js).
      threads: liveById,
    });
    if (!derived) continue;
    const prev = state.threads?.[threadId];
    if (recordCovers(prev, derived.key)) continue;
    // Older than the watcher's first start: record, never send (no first-run flood, even for a
    // thread missing from the first snapshot). On the baseline pass also anything not provably
    // newer, but a state reached after the start (e.g. the launch that started the watcher) sends.
    // Not a request open in a thread the bot claimed: it waits on the bot, however old.
    const asksClaimer = Boolean(claimedAt) && (derived.status === QUESTION_STATUS || derived.status === APPROVAL_STATUS);
    if (!asksClaimer && (isBefore(derived.at, notBefore) || (baseline && !isAtOrAfter(derived.at, notBefore)))) {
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
    // A delegated helper's request (lib/wake/helpers.js) is no end of the thread's runs, whatever its latest run did.
    const unstarted = isUnstartedEnd(live) && derived.status !== STALLED_STATUS && !derived.helper;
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
    // A wake the thread's cap holds stands (lib/watcher/core/cap.js): a duplicate isn't recorded over it, which would
    // lose the held wake and the count of what it stands for.
    if (sent && prev?.outcome === "cap-held") continue;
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
