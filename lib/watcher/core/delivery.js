import { findBotConfig } from "../../state/notify-config.js";
import { duplicateOf, recordCovers } from "./planning.js";
import { hasPendingHold, isUnstartedEnd } from "../../wake/derive.js";
import { isShellThreadSettled } from "../../shell-thread.js";
import { wakeId } from "../../wake/payload.js";
import { APPROVAL_STATUS, IDLE_UNSETTLED_STATUS, isBusy, JOB_RUNNING_STATUS, LIMIT_STATUS, PAUSED_STATUS, QUESTION_STATUS, STALLED_STATUS, TERMINAL_RUN_STATUSES } from "../../wake/statuses.js";
import { HELD_STATES } from "../../state/takeover-store.js";
import { wantsResult } from "../../wake/result.js";
import { BOT_WAIT_RECHECK_MS, MAX_DELIVERY_ROUNDS, WOKEN_PER_THREAD_MAX } from "./constants.js";
import { wokeFor } from "./finals.js";
import { runEndStatus, runOfKey, statusOfKey } from "./runs.js";
import { createWakeBlocks } from "./wake-blocks.js";
import { foldedEndsField } from "./folds.js";
import { pooledThreadIds, quietFold, withHints } from "../../wake/hints.js";
import { GROUP_HELD, GROUP_RELEASED, POOL_HELD, POOL_RELEASED } from "./groups.js";
import { CAP_HELD } from "./cap.js";
import { STALE_DROPPED, staleReason } from "./stale.js";
import { NUDGE_MESSAGE } from "../../wake/policy.js";
import { redactSecrets } from "../../redact.js";

/** A question or approval answered (or gone) before its wake could go out: recorded, not sent. */
const REQUEST_GONE = "request-gone";
/** Records of a wake held to go out later, which a dropped request never replaces. */
const HELD_OUTCOMES = new Set([GROUP_HELD, POOL_HELD, CAP_HELD]);

/** Record outcomes that told the bot of the state recorded (see toldOfRun). */
const TOLD_OUTCOMES = new Set(["notified", "dry-run", "duplicate", "seen-by-bot", "superseded", STALE_DROPPED, "request-gone", GROUP_RELEASED, POOL_RELEASED]);

/** The run a wake (wakeId: `<run>|<status>`, `<run>#<n>|job-running`) is about; null for a question or approval. */
function runOfWakeId(id) {
  const bar = id.lastIndexOf("|");
  const status = id.slice(bar + 1);
  if (bar < 0 || status === QUESTION_STATUS || status === APPROVAL_STATUS) return null;
  return id.slice(0, bar).replace(/#\d+$/, "");
}

/** The status a wake (wakeId: `<run or request>|<status>`) went out with. */
const statusOfWakeId = (id) => id.slice(id.lastIndexOf("|") + 1);

/** A wake status that is a run's end (a `limit` wake is a `failed` end). */
const isEndStatus = (status) => TERMINAL_RUN_STATUSES.has(runEndStatus(status));

/**
 * A wake with `status` (its woken entry or record `w`) told the bot that its run ended: the end itself, or a wake sent
 * only once the run had ended and standing for that end: a low-usage pause (it covers the run's end), an idle reminder,
 * or an unwoken stall (`unwoken`: a finished turn that got no wake, finals.js). Not a pending-work stall nor a
 * `job-running` wake: those say the turn is still waiting on work, and the run's end still goes out after them.
 */
const standsForEnd = (status, w) =>
  isEndStatus(status) || status === PAUSED_STATUS || status === IDLE_UNSETTLED_STATUS || (status === STALLED_STATUS && w?.unwoken === true);

/** A non-retryable failure: the HTTP status when there is one, else just rejected (e.g. an unknown connector). */
export const rejectedOutcome = (res) => (res.status != null ? `rejected-${res.status}` : "rejected");

export const withUsage = (payload, usage) => (usage ? { ...payload, usage } : payload);

/** `foldedEnds` entries carry their run's last message (wake-blocks.js withFoldedMessages). */
const hasFoldedText = (list) => Array.isArray(list) && list.some((e) => e?.lastMessage !== undefined);
const withoutFoldedText = (list) => list.map((e) => {
  if (!e || typeof e !== "object") return e;
  const { lastMessage: _m, ...rest } = e;
  return rest;
});

/**
 * Sending wakes: one delivery per thread at a time (a state reached meanwhile is queued and sent next),
 * the last checks right before each POST, and recording what went out (re-sends are resends.js). A bot
 * waiting on the thread with `--wait` gets nothing until its wait ends. At most one wake per (thread,
 * run, status) ever goes out (see wakeId): the wakes sent are kept in the state file (`woken`), so a restart or a
 * reboot sends none of them again; only a re-send may repeat one.
 * @param {object} ctx the core's shared context
 */
export function createDelivery(ctx) {
  const { deps, state, log, liveById, inFlight, queued, stats, isoNow, persistNow, schedulePersist, takeoverOn, dryRun } = ctx;
  const { post, readConfig } = deps;
  const { usageFor, withResult, withApproval, withQuestion, withThreadPr, withFlags, withFoldedMessages, endedEarly, prune } = createWakeBlocks(ctx);
  /** threadId -> when a completed held for a queued follow-up (queuedHoldUntil) is looked at again */
  const queuedTimers = new Map();
  /** threadId -> { runId, at }: the turn nudged to carry on (nudgeEarlyEnd), until a wake for the thread is delivered */
  state.nudges ??= {};
  /**
   * threadId -> key -> delivery rounds failed so far for that wake, oldest first: cleared once it is sent or
   * given up on, at most WOKEN_PER_THREAD_MAX per thread (one the thread moved past is never retried).
   */
  const failedRounds = new Map();
  const roundsFailed = (threadId, key) => failedRounds.get(threadId)?.get(key) ?? 0;
  function setRoundsFailed(threadId, key, rounds) {
    const keys = failedRounds.get(threadId) ?? new Map();
    keys.delete(key);
    if (rounds > 0) keys.set(key, rounds);
    while (keys.size > WOKEN_PER_THREAD_MAX) keys.delete(keys.keys().next().value);
    if (keys.size) failedRounds.set(threadId, keys);
    else failedRounds.delete(threadId);
  }
  /** threadIds with a pending re-check while a bot waits on them */
  const waitRecheck = new Set();
  /** threadIds with a foldable (completed or final) wake currently in flight (merge-watch coordination) */
  const inFlightFoldable = new Set();
  /** threadId -> deadline (ms) for a wake deferred while a merge for its PR is in progress */
  const mergeDeferTimers = new Map();
  const recordedPrUrlsOf = (threadId) => {
    if (typeof deps.recordedPrUrls !== "function") return [];
    try {
      return deps.recordedPrUrls(threadId) ?? [];
    } catch {
      return [];
    }
  };
  /**
   * threadId -> wakeId -> { sentAt, resends }: a wake sent for it (its POST started) and its re-sends so far, oldest
   * first, at most WOKEN_PER_THREAD_MAX per thread. Kept in the state file (`woken`, written with the wake's record),
   * so it outlives this watcher; dropped with the thread's other state once it is gone (evaluate.js).
   */
  state.woken ??= {};
  const woken = state.woken;
  /** A pass is queued for the final wakes of threads whose wakes were skipped on a settle (deliver's afterSettleSkip). */
  let settlePassQueued = false;
  /** threadId -> the skip last logged for it, so a wake skipped on every pass is logged once */
  const skipLogged = new Map();

  /** That wake was sent, by this watcher or an earlier one: `{ sentAt, resends }`, else null. */
  const wasWoken = (threadId, key, status) => woken[threadId]?.[wakeId(key, status)] ?? null;
  /**
   * `payload`: as sent; an approval only the user can answer is noted (`userOnly`), so a `duplicate` of it is never re-sent.
   * The moment the wake is about (`at`, its payload's; for a stall also `since`, its `idleSince`) is kept for staleBehind.
   */
  function noteWoken(threadId, key, status, sentAt, payload) {
    const ids = (woken[threadId] ??= {});
    const id = wakeId(key, status);
    delete ids[id];
    const at = typeof payload?.at === "string" ? payload.at : undefined;
    ids[id] = {
      sentAt,
      resends: 0,
      ...(at ? { at } : {}),
      ...(payload?.approval?.answerable === false ? { userOnly: true } : {}),
      ...(payload?.unwoken === true ? { unwoken: true } : {}),
      // A stall's `at` is when it came due (its run went quiet a stall window before): when the run went quiet is kept
      // too, the moment an earlier run's end is compared with (staleBehind).
      ...(status === STALLED_STATUS && typeof payload?.idleSince === "string" ? { since: payload.idleSince } : {}),
    };
    noteListed(threadId, key, payload, sentAt);
    const all = Object.keys(ids);
    for (const old of all.slice(0, Math.max(0, all.length - WOKEN_PER_THREAD_MAX))) delete ids[old];
    schedulePersist();
  }

  /**
   * The other approvals an approval wake (`key`) listed (`approvals`, wake-blocks.js): told with it, so none wakes the bot
   * again when the thread shows it next (it is recorded as a duplicate of this one, and re-sent with it while unread).
   * One already noted keeps its own entry.
   */
  function noteListed(threadId, key, payload, sentAt) {
    if (payload?.status !== APPROVAL_STATUS || !Array.isArray(payload.approvals)) return;
    const ids = (woken[threadId] ??= {});
    const at = typeof payload.at === "string" ? payload.at : undefined;
    for (const a of payload.approvals) {
      const other = typeof a?.requestId === "string" ? `approval:${a.requestId}` : null;
      if (!other || other === key) continue;
      const oid = wakeId(other, APPROVAL_STATUS);
      if (ids[oid]) continue;
      ids[oid] = { sentAt, resends: 0, ...(at ? { at } : {}), ...(a.answerable === false ? { userOnly: true } : {}), listedIn: key };
    }
    schedulePersist();
  }

  /**
   * The bot was told that run `runId` ended: a wake about that run went out to it (`woken`: its end, a stall, a
   * pause, a job-running or idle reminder, by this watcher or an earlier one), the thread's record is one (sent,
   * a duplicate of one sent, or seen in the bot's `--wait`), or a bot's `--wait` returned that run's end while no
   * watcher looked (its sent log's `seen`, read last: it reads files). A delivery given up on, or one never sent, is no
   * telling. A notice folded on purpose (`folded`: a compaction's end, a limit or pause the thread resumes from, notices.js)
   * counts too: it needs nothing of the bot, so a day of quiet after it is no turn the bot missed (no idle reminder);
   * unless an end folded for the thread's next wake (its own included: a run end folded as moved past, not a notice)
   * still has something to read (that wake is the bot's only news of it).
   * `endOnly`: only a wake that told the bot the run's end itself counts (standsForEnd): not a pending-work stall nor a
   * `job-running` wake, after which the run's end is still news.
   */
  function toldOfRun(threadId, runId, endOnly = false) {
    if (!runId) return false;
    const counts = (status, w) => !endOnly || standsForEnd(status, w);
    if (Object.entries(woken[threadId] ?? {}).some(([id, w]) => runOfWakeId(id) === runId && counts(statusOfWakeId(id), w))) return true;
    const rec = state.threads[threadId];
    const quietFolded = rec?.outcome === "folded" && ctx.folds.forWake(threadId, null).every(quietFold);
    if (rec && (TOLD_OUTCOMES.has(rec.outcome) || quietFolded)) {
      if (runOfKey(rec.key) === runId && counts(rec.payload?.status ?? rec.status ?? statusOfKey(rec.key), rec)) return true;
      // A later run's end the record stands for (`covers`): told only as far as the record itself told the bot.
      if (runOfKey(rec.covers) === runId && counts(rec.payload?.status ?? rec.status ?? statusOfKey(rec.key), rec)) return true;
    }
    if (typeof deps.readSent !== "function") return false;
    try {
      for (const keys of deps.readSent(threadId)?.seen?.values() ?? []) for (const key of keys) if (runOfKey(key) === runId && counts(statusOfKey(key))) return true;
    } catch {
      /* unreadable: not known to be told */
    }
    return false;
  }

  /**
   * The bot was told of the end `key` (`<status>:<runId>`) itself, not just of its run (toldOfRun): that wake went out
   * (`woken`; a `failed` end as `limit` too), or the thread's record standing for it (recordCovers) told the bot.
   */
  function toldOfEnd(threadId, key) {
    const status = statusOfKey(key);
    if (!status) return false;
    if ([status, ...(status === "failed" ? [LIMIT_STATUS] : [])].some((s) => wasWoken(threadId, key, s))) return true;
    const rec = state.threads[threadId];
    return TOLD_OUTCOMES.has(rec?.outcome) && recordCovers(rec, key);
  }

  /**
   * An unwoken stall about run `runId` told the bot (finals.js): sent only once that run had ended with no wake, so it stood
   * for that end. A pending-work stall doesn't: it said the turn still waited on work. A stall kept by a watcher from before
   * the `unwoken` mark counts as a pending-work one (the end then goes out: when in doubt the wake goes out).
   */
  function toldByUnwokenStall(threadId, runId) {
    const key = `${STALLED_STATUS}:${runId}`;
    const sent = wasWoken(threadId, key, STALLED_STATUS);
    if (sent) return sent.unwoken === true;
    const rec = state.threads[threadId];
    return rec?.key === key && rec.unwoken === true && TOLD_OUTCOMES.has(rec.outcome);
  }

  /**
   * A wake already delivered for the thread is about a later point than `item`: a newer run (by the backend's run order)
   * at a later moment, or the same run at a later moment. Then `item` came late (held for pending work, jobs, a settle
   * window, a delivery queue) and the bot has moved past it: the wakeId of that newer wake, else null. A run's end is
   * never stale behind a wake of its own run that didn't tell the bot of that end (a pending-work stall, standsForEnd):
   * the stall said the turn still waited on work, and the end is the change the bot is waiting for. The same goes for
   * a wake that stands for the end (a low-usage pause, an idle reminder, an unwoken stall). Only such a wake behind one
   * that told the bot of the end (the end sent as another status, a pause, an idle reminder or an unwoken stall), and a
   * pending-work stall behind any later wake of its run, are. A newer run's wake about an earlier moment doesn't count (an earlier run
   * that kept going and ended after it is news, see planHiddenEnds), nor one whose moment is unknown (a wake kept by an
   * older watcher): when in doubt the wake goes out. Not for a question or approval (about a request, not a run), a final wake (a settled thread's last word), a
   * worktree stall (sent after its run's end by design), nor against a `job-running` wake (the jobs' end still brings
   * that run's result). Runs the backend doesn't number are compared only with themselves.
   */
  function staleBehind(item) {
    const status = item.payload?.status;
    if (item.final || item.worktreeStall || status === QUESTION_STATUS || status === APPROVAL_STATUS || status === JOB_RUNNING_STATUS) return null;
    const run = runOfKey(item.key);
    if (!run) return null;
    const n = ctx.runOrdinal(run);
    const at = Date.parse(item.payload?.at ?? "");
    const own = wakeId(item.key, status);
    const end = standsForEnd(status, item);
    for (const [id, w] of Object.entries(woken[item.threadId] ?? {})) {
      const wrun = runOfWakeId(id);
      if (!wrun || id === own || id.endsWith(`|${JOB_RUNNING_STATUS}`)) continue;
      const m = ctx.runOrdinal(wrun);
      const numbered = n > 0 && m > 0;
      const wAt = Date.parse(w?.at ?? "");
      // A newer run's stall is about when that run went quiet (`since`), not when the stall came due: an earlier run that
      // ended in between is news.
      const wSince = Date.parse(w?.since ?? w?.at ?? "");
      if (numbered && m > n && Number.isFinite(wSince) && Number.isFinite(at) && wSince >= at) return id;
      if ((numbered ? m === n : wrun === run) && wAt > at && (!end || standsForEnd(statusOfWakeId(id), w))) return id;
    }
    return null;
  }

  /** The thread's wake went on: its next skip is logged again. */
  const resetSkipLog = (threadId) => skipLogged.delete(threadId);
  /** Log a skip once until what the thread's wake does changes (it is sent, recorded, or skipped otherwise). */
  function logSkip(event, fields) {
    const what = `${event}|${fields.status}`;
    if (skipLogged.get(fields.threadId) === what) return;
    skipLogged.set(fields.threadId, what);
    log(event, fields);
  }

  /** Whether `key` is the end of a run that never started (a queued follow-up cancelled): no finished turn of its own. */
  function endedUnstarted(threadId, key, wakeStatus) {
    const status = runEndStatus(wakeStatus);
    const live = liveById.get(threadId);
    const run = runOfKey(key);
    return Boolean(run) && status !== "completed" && TERMINAL_RUN_STATUSES.has(status) && live?.latestRunId === run && !live.latestRunStartedAt;
  }

  /**
   * `unstarted`: decided when the wake was planned (a newer run may be the latest by the time its delivery
   * records it); when not given, decided now.
   */
  function record(threadId, entry, unstarted) {
    skipLogged.delete(threadId);
    if (unstarted ?? endedUnstarted(threadId, entry?.key, entry?.status)) entry = { ...entry, unstarted: true };
    // A question or approval wake recorded over a run end the low-usage pause stands for (its delivery landed
    // after that end, maybe after the pause is gone): it stands for that end too, which so never wakes the bot.
    const prev = state.threads[threadId];
    if ((entry?.status === QUESTION_STATUS || entry?.status === APPROVAL_STATUS) && !entry.covers) {
      const covered =
        prev?.outcome === "pause-pending"
          ? prev.key
          : prev?.status === PAUSED_STATUS || prev?.status === QUESTION_STATUS || prev?.status === APPROVAL_STATUS
            ? prev.covers
            : null;
      if (covered) entry = { ...entry, covers: covered };
    }
    // Don't persist the result block; re-sends rebuild it fresh through withResult. Nor the results of the wake group
    // members or pooled ends it carried (a re-send lists them without, and its `readNeeded` says so).
    if (entry?.payload?.result !== undefined) {
      const { result: _r, ...payloadNoResult } = entry.payload;
      entry = { ...entry, payload: payloadNoResult };
    }
    if (entry?.payload?.group?.members?.some((m) => m.result !== undefined || hasFoldedText(m.foldedEnds))) {
      const members = entry.payload.group.members.map(({ result: _r, ...m }) => (hasFoldedText(m.foldedEnds) ? { ...m, foldedEnds: withoutFoldedText(m.foldedEnds) } : m));
      entry = { ...entry, payload: { ...entry.payload, group: { ...entry.payload.group, members } } };
    }
    // Nor the folded ends' messages (thread content, as the result): a re-send lists those ends without them.
    if (hasFoldedText(entry?.payload?.foldedEnds)) entry = { ...entry, payload: { ...entry.payload, foldedEnds: withoutFoldedText(entry.payload.foldedEnds) } };
    // Nor the pooled ends it carried, at all: they were told once, and a re-send is about this wake's own thread (a
    // pooled thread may be settled or the user's by then). Only their thread ids are kept (`pooledThreadIds`, outside
    // the payload a re-send reads), so an audit can see what the wake carried.
    if (entry?.payload && Object.hasOwn(entry.payload, "pooled")) {
      const ids = pooledThreadIds(entry.payload);
      const { pooled: _p, ...rest } = entry.payload;
      entry = { ...entry, payload: rest, ...(ids.length ? { pooledThreadIds: ids } : {}) };
    }
    state.threads[threadId] = entry;
    // A re-send of a wake this watcher sent: a `duplicate` of it later carries on from this count.
    const note = entry?.resends ? wasWoken(threadId, entry.key, entry.payload?.status ?? entry.status) : null;
    if (note) note.resends = Math.max(note.resends, entry.resends);
    // The pause wake is decided (sent, or not for good): a pause never sends it again, whatever is recorded next.
    const pause = state.pauses?.[threadId];
    if (pause && entry?.key === pause.wakeKey) pause.woken = true;
    // A job-running wake recorded (sent, or decided): the hold's next one is a cap length later.
    const jh = state.jobHolds?.[threadId];
    if (jh && entry?.key === `${JOB_RUNNING_STATUS}:${jh.runId}#${(jh.capWakes ?? 0) + 1}`) {
      jh.capWakes = (jh.capWakes ?? 0) + 1;
      jh.lastCapAt = entry.at ?? isoNow();
    }
    persistNow();
  }

  /**
   * The thread's bot is mid `--wait` on it ("waiting"), or its wait already returned this state ("seen"). Otherwise null.
   */
  function botHasIt(item) {
    if (typeof deps.readSent !== "function") return null;
    let sent;
    try {
      sent = deps.readSent(item.threadId);
    } catch {
      return null;
    }
    const bot = String(item.bot).toLowerCase();
    if (sent?.waiting?.has(bot)) return "waiting";
    if (sent?.seen?.get(bot)?.has(item.key)) return "seen";
    return null;
  }

  /**
   * Until when a `completed` waits for the follow-up queued behind it (the bot's `holdWhileQueued`, lib/wake/policy.js):
   * the thread's latest run is a follow-up only queued, not started, with nothing running. It is held (left unrecorded)
   * until that follow-up starts (its end is then folded into the follow-up's wake, as moved on) or, at most, a stall window
   * after the end; null when it isn't held. Never a final, looked-up, released or failed end: those go out as before.
   */
  function queuedHoldUntil(item, current) {
    if (!current || item.payload.status !== "completed" || item.payload.awaiting || item.final || item.hidden || item.earlierEnd || item.poolRelease || item.groupRelease || item.capRelease) return null;
    if (ctx.wakePolicyFor(item.bot)?.holdWhileQueued !== true) return null;
    const queuedOnly = current.status === "queued" && current.activeRunId == null && !current.latestRunStartedAt && current.latestRunId !== runOfKey(item.key);
    if (!queuedOnly) return null;
    const end = Date.parse(item.payload.at ?? "");
    const until = (Number.isFinite(end) ? end : ctx.nowMs()) + ctx.stallMs;
    return ctx.nowMs() < until ? until : null;
  }

  /**
   * A settled thread's final wake is dropped (the bot's `settledFinal: "drop"`, lib/wake/policy.js): the thread is done and
   * nothing waits on the bot. Not when a merge the bot queued for its PR still has to report (that wake tells it, and this
   * one folds it), when its wake group folds its merges (groups.js holds it for the group's one wake), nor when the bot
   * keeps the thread open (`keep-open`: it means to carry on with it, keep-open.js unsettles it). Only a `completed` that
   * awaits nothing: a failure, a stall or a turn that asked the bot something still goes out.
   */
  const MUST_ACT_ENDS = new Set(["failed", "interrupted", "cancelled", "rolled_back", "stalled"]);
  function dropsSettledFinal(item) {
    const policy = ctx.wakePolicyFor(item.bot);
    if (policy?.settledFinal !== "drop") return false;
    if (item.payload.status !== "completed" || item.payload.awaiting || item.payload.unstarted) return false;
    // Nor when an end it carries is one the bot must act on (a failure, a stall).
    if (ctx.folds.forWake(item.threadId, null).some((e) => MUST_ACT_ENDS.has(e.status) && !e.unstarted)) return false;
    if (policy.groupMerges === true && ctx.groups.groupOf(item.threadId)) return false;
    try {
      if (deps.isKeptOpen?.(item.threadId) === true) return false;
    } catch {
      return false;
    }
    try {
      return !ctx.mergeWake?.pendingFor?.(item.threadId, item.bot, recordedPrUrlsOf(item.threadId));
    } catch {
      return false;
    }
  }

  /** `item` (a run end or stall planned from the thread's state) is no longer what `current` shows. */
  function isMovedOn(item, current) {
    const status = item.payload.status;
    // A settled member held for its wake group (groups.js keepsSettled): its release is the group's wake, not a state.
    if (item.groupRelease && ctx.groups.keepsSettled(item.threadId)) return false;
    if (status === STALLED_STATUS) {
      if (item.worktreeStall) {
        // A worktree-stall wake fires after `completed` is already sent; `derive` returns `completed`,
        // so the normal "moved on" check would drop it. Moved on only if a new run started.
        return Boolean(current && current.latestRunId !== runOfKey(item.key));
      }
      if (item.unwoken) return ctx.finals.unwokenStall(item.threadId, current, item.bot)?.key !== item.key && ctx.derive(current)?.key !== item.key;
      return ctx.derive(current)?.key !== item.key;
    }
    if (item.final || item.hiddenEnd || !TERMINAL_RUN_STATUSES.has(runEndStatus(status))) return false;
    if (!isBusy(current) && ctx.derive(current)?.key === item.key) return false;
    // A follow-up only queued, not started: it may yet be cancelled unstarted, which wakes nobody. Not moved on.
    return !(current.status === "queued" && current.activeRunId == null && !current.latestRunStartedAt);
  }

  function recheckAfterWait(threadId) {
    if (waitRecheck.has(threadId)) return;
    waitRecheck.add(threadId);
    deps.later?.(BOT_WAIT_RECHECK_MS, () => {
      waitRecheck.delete(threadId);
      ctx.evaluate();
    });
  }

  /**
   * A stall of a thread whose account has nothing left until a reset still ahead waits for that reset (waits.js): true,
   * left unrecorded, and its window counts from the reset. Never a final wake (the thread is settled: no wait matters).
   * Asked after the last checks before a POST (settled, absorbed, owner), so a stall that is dropped stays dropped.
   */
  function waitsForReset(item, usage) {
    // A stall the pool or group releases, or an overdue notice, passed this check when it was first to go out.
    if (item.payload.status !== STALLED_STATUS || item.final || item.poolRelease || item.groupRelease || item.overdue) return false;
    const resetMs = ctx.waits.noteAccountReset(item.threadId, usage);
    if (!Number.isFinite(resetMs)) return false;
    if (item.worktreeStall && state.worktreeStalls[item.threadId]?.runId === item.runId) {
      // Decided again once the wait is over (maintainWorktreeStalls checks the worktree afresh then).
      delete state.worktreeStalls[item.threadId];
      schedulePersist();
    }
    log("stall-waits-reset", { bot: item.bot, threadId: item.threadId, resetAt: new Date(resetMs).toISOString() });
    ctx.waits.recheck(item.threadId);
    return true;
  }

  /**
   * A question or approval wake whose request the thread no longer shows waiting: answered, its run ended, or another
   * request shown in its place (whose own wake lists every approval still pending, wake-blocks.js withApproval).
   */
  function requestGone(item, current) {
    const status = item.payload?.status;
    if (status !== APPROVAL_STATUS && status !== QUESTION_STATUS) return false;
    return current.pendingRuntimeRequest?.id !== item.key.slice(item.key.indexOf(":") + 1);
  }

  function deliver(item) {
    const { limitChangeHolds, withLimitResume } = ctx.limits;
    /** This wake was skipped because the thread settled, which put the thread on the final-wake watch just now. */
    let skippedSettled = false;
    item = { ...item, payload: withLimitResume(item.threadId, item.key, item.payload) };
    const base = {
      bot: item.bot,
      key: item.key,
      status: item.payload.status,
      ...(item.unwoken ? { unwoken: true } : {}),
      ...(item.covers ? { covers: item.covers } : {}),
      ...(item.final ? { final: true } : {}),
    };
    // A handback while this is in flight sets the baseline; recording this older state over it
    // would make the post-delivery evaluate replay what the handback absorbed.
    const gen = ctx.stepIn.handbackGenOf(item.threadId);
    // A run's end kept apart from a later run's record (see planHiddenEnds): marked done, never recorded over it. So is a
    // final wake about an earlier folded end (finals.js): the record stays the latest run's, which the bot has; the
    // folds it carried and `woken` decide it.
    const recordItem = (entry) => {
      if (item.hidden) item.hidden.done = true;
      else if (!item.earlierEnd) record(item.threadId, entry, item.unstarted);
      // Decided (sent, seen in a --wait, the user's, refused…): its own folded entry is done with, so it isn't planned again.
      else ctx.folds.clear(item.threadId, [], item.key);
    };
    /** A run end of this wake that goes out on its own no more: listed in the thread's next wake instead. */
    const fold = () => {
      if (!item.final && TERMINAL_RUN_STATUSES.has(runEndStatus(item.payload.status))) {
        ctx.folds.add(item.threadId, { key: item.key, status: item.payload.status, at: item.payload.at });
      }
    };
    /**
     * A notice the bot needn't act on (notices.js): recorded as `folded` and listed in the thread's next wake
     * instead of going out. `payload` is the wake as it would have gone out (without the ends folded into it).
     */
    const foldNotice = (fold, payload) => {
      log("wake-folded", { bot: item.bot, threadId: item.threadId, status: payload.status, reason: fold.reason, ...(fold.wakeBy ? { wakeBy: fold.wakeBy } : {}) });
      if (ctx.stepIn.handbackGenOf(item.threadId) !== gen) return;
      ctx.folds.add(item.threadId, { key: item.key, status: payload.status, at: payload.at, notice: fold.notice });
      setRoundsFailed(item.threadId, item.key, 0);
      recordItem({ ...base, at: isoNow(), outcome: "folded", payload, ...(fold.wakeBy ? { wakeBy: fold.wakeBy } : {}) });
    };
    /**
     * A member's `completed` held for the rest of its wake group, or any wake held for the bot's wake pool (groups.js
     * `holds`): recorded `group-held` or `pool-held` with the wake as it would have gone out (its question or approval
     * block kept; its result is rebuilt when a later wake carries it), not sent.
     */
    const holdFor = (kind, payload) => {
      if (kind === "pool") log("wake-pool-held", { bot: item.bot, threadId: item.threadId, status: payload.status });
      else log("wake-group-held", { bot: item.bot, threadId: item.threadId, status: payload.status, group: ctx.groups.groupOf(item.threadId)?.name ?? null, ...(item.final ? { settled: true } : {}) });
      if (ctx.stepIn.handbackGenOf(item.threadId) !== gen) return;
      setRoundsFailed(item.threadId, item.key, 0);
      const now = isoNow();
      // A settled member's final wake held for its group (groups.js): a group member's end like the rest, no final wake.
      const { final: _f, ...held } = base;
      const { final: _pf, ...heldPayload } = payload;
      recordItem({ ...held, at: now, heldAt: now, outcome: kind === "pool" ? POOL_HELD : GROUP_HELD, payload: heldPayload });
      if (kind === "pool") ctx.groups.pooled(item.threadId, item.bot);
    };
    const recordUnlessHandedBack = (entry) => {
      if (ctx.stepIn.handbackGenOf(item.threadId) !== gen) {
        log("record-skipped-handed-back", { bot: item.bot, threadId: item.threadId, status: item.payload.status });
        return;
      }
      recordItem(entry);
    };
    /**
     * Whether this `completed` wake is about a turn that ended mid-step (wake-blocks.js endedEarly, read with its result):
     * `"nudge"` to send the thread NUDGE_MESSAGE instead (the bot's `nudgeEarlyEnd`, the first time since the bot last
     * heard from the thread), `"again"` when the turn after a nudge ended early too (woken, `nudged`), `"early"` to wake
     * the bot saying so (`earlyEnd`), null for any other wake. Only a turn's own end, the thread's latest and idle.
     */
    /** `runId` is the run a nudge (`prior`) started, or the one right after it: by run order, else within a stall window. */
    const followsNudge = (prior, runId) => {
      const a = ctx.runOrdinal(prior.runId);
      const b = ctx.runOrdinal(runId);
      if (a > 0 && b > 0) return b > a && b - a <= 2;
      return ctx.nowMs() - Date.parse(prior.at ?? "") <= ctx.stallMs;
    };
    const earlyEndOf = (it, payload) => {
      if (payload.status !== "completed" || payload.awaiting || payload.unstarted) return null;
      if (it.final || it.hidden || it.earlierEnd || it.unwoken || it.poolRelease || it.groupRelease || it.capRelease) return null;
      if (!endedEarly(it.threadId, it.key)) return null;
      const live = liveById.get(it.threadId);
      if (!live || live.latestRunId !== runOfKey(it.key) || isBusy(live)) return "early";
      let prior = state.nudges[it.threadId];
      // Only the turn the nudge started (or the one after a follow-up it cancelled) ends early "again": a nudge whose
      // turn's end reached the bot some other way (carried in another wake, folded) is forgotten by a later early end.
      if (prior && prior.runId !== runOfKey(it.key) && !followsNudge(prior, runOfKey(it.key))) {
        delete state.nudges[it.threadId];
        schedulePersist();
        prior = undefined;
      }
      if (prior && prior.runId !== runOfKey(it.key)) return "again";
      const canNudge = !dryRun && ["sendMessage", "messageIds", "recordSent"].every((k) => typeof deps[k] === "function");
      return canNudge && !prior && ctx.wakePolicyFor(it.bot)?.nudgeEarlyEnd === true ? "nudge" : "early";
    };
    /**
     * Send the thread NUDGE_MESSAGE (recorded in the bot's sent log first, so it is never taken for the user stepping
     * in): the wake is recorded `nudged` (not told: a nudge that starts nothing still gets the unwoken stall) and its end
     * folded into the thread's next wake (`nudged: true`). Resolves false when the message couldn't be sent (the wake then
     * goes out as usual, with `earlyEnd`).
     */
    const nudge = (payload) => {
      const runId = runOfKey(item.key);
      let ids;
      try {
        ids = deps.messageIds();
      } catch (e) {
        log("nudge-failed", { bot: item.bot, threadId: item.threadId, runId, error: redactSecrets(String(e?.message ?? e)) });
        return Promise.resolve(false);
      }
      return Promise.resolve()
        .then(() => {
          if (ctx.stepIn.handbackGenOf(item.threadId) !== gen) throw new Error("the user took the thread meanwhile");
          deps.recordSent(item.bot, item.threadId, ids.messageId);
          return deps.sendMessage(item.threadId, { text: NUDGE_MESSAGE, ...ids });
        })
        .then(
          () => {
            const at = isoNow();
            state.nudges[item.threadId] = { runId, at };
            log("wake-nudged", { bot: item.bot, threadId: item.threadId, runId, status: payload.status });
            ctx.folds.add(item.threadId, { key: item.key, status: payload.status, at: payload.at, notice: { nudged: true } });
            setRoundsFailed(item.threadId, item.key, 0);
            recordUnlessHandedBack({ ...base, at, outcome: "nudged", payload });
            return true;
          },
          (e) => {
            // The id stays recorded: a send that timed out may still have landed, and must never read as the user typing.
            log("nudge-failed", { bot: item.bot, threadId: item.threadId, runId, error: redactSecrets(String(e?.message ?? e)) });
            return false;
          },
        );
    };
    // Checked at send time too: a state queued behind another delivery may belong to a thread that was settled meanwhile.
    const settledNow = () => {
      const current = liveById.get(item.threadId);
      // An overdue notice (notices.js) only while the thread still shows the state it was folded for: resumed
      // meanwhile (while usage or the result was read), its next wake lists the notice instead.
      if (item.overdue && !ctx.notices.stillCurrent(item.threadId, item.key, item.covers)) {
        logSkip("skip-moved-on", { bot: item.bot, threadId: item.threadId, status: item.payload.status, overdue: true });
        return true;
      }
      // The thread was stopped, settled or archived after what this wake is about, or the bot's own stop or settle
      // ended its run (stale.js): the bot has moved on, so it is dropped (recorded as told: nothing sends it later).
      // Before the settle check: a thread the bot settled owes no final wake for it either.
      const stale = staleReason(item, current, ctx.botMarks?.get(item.threadId), { afterStop: ctx.wakePolicyFor(item.bot)?.dropAfterStop === true });
      if (stale) {
        logSkip("skip-stale-thread", { bot: item.bot, threadId: item.threadId, status: item.payload.status, reason: stale });
        // A drop on the stop keeps when the stop was, so only a stop that failed soon after brings it back (evaluate.js).
        const stopAt = stale === "stopped-thread" ? { stoppedAt: ctx.botMarks?.get(item.threadId)?.stoppedAt } : {};
        recordItem({ ...base, at: isoNow(), outcome: STALE_DROPPED, reason: stale, ...stopAt, payload: item.payload });
        return true;
      }
      // A settled thread's final wake, nothing waiting on the bot (dropsSettledFinal): dropped with the ends it carried,
      // recorded as told, so no final wake is planned for it again.
      if (item.final && current && isShellThreadSettled(current) && dropsSettledFinal(item)) {
        logSkip("skip-settled-final", { bot: item.bot, threadId: item.threadId, status: item.payload.status, ...(item.earlierEnd ? { earlierEnd: true } : {}) });
        ctx.folds.clear(item.threadId, ctx.folds.forWake(item.threadId, null), item.key);
        recordItem({ ...base, at: isoNow(), outcome: STALE_DROPPED, reason: "settled-final", payload: item.payload });
        return true;
      }
      // A final wake is for a settled thread (see planFinalWakes). A settle is not the thread moving on: an end the bot
      // has not heard of goes out as the thread's final wake instead (finals.js watchSettles), planned once this is done.
      if (current && isShellThreadSettled(current) && !item.final && !(item.groupRelease && ctx.groups.keepsSettled(item.threadId))) {
        logSkip("skip-settled", { bot: item.bot, threadId: item.threadId, status: item.payload.status });
        // Once per settle: a thread already watched (or with nothing owed) gets no extra pass.
        skippedSettled = ctx.finals.noteSettle(item.bot, item.threadId, current);
        return true;
      }
      // An approval or question no longer waiting (answered, or the run ended) since it was planned: nothing to send.
      // Recorded as if it went (`request-gone`), so it stands for what such a wake would have (a pause's end it is
      // recorded over); not over a held wake still to go out (a pool, group or cap hold), which stands.
      if (current && requestGone(item, current)) {
        logSkip("skip-request-gone", { bot: item.bot, threadId: item.threadId, status: item.payload.status });
        // Only when the thread shows no request at all: with another one shown, this one may still be pending behind it,
        // and is planned again (unrecorded) when the thread shows it.
        if (!current.pendingRuntimeRequest?.id && !HELD_OUTCOMES.has(state.threads[item.threadId]?.outcome)) recordItem({ ...base, at: isoNow(), outcome: REQUEST_GONE });
        return true;
      }
      // Sent once already, by this watcher or an earlier one (the state came back after another was recorded over
      // it, or a restart planned it again; a final wake too). Recorded with when it went out and its re-sends so far,
      // so it is still re-sent (on that wake's count, not a new one) if the bot has not read the thread since.
      const sent = wasWoken(item.threadId, item.key, item.payload.status);
      if (sent) {
        log("duplicate-wake-blocked", { bot: item.bot, threadId: item.threadId, status: item.payload.status, key: item.key });
        // Not over a wake the thread's cap holds (cap.js), which stands with the count of what it stands for.
        if (state.threads[item.threadId]?.outcome !== CAP_HELD) recordItem({ ...base, at: isoNow(), outcome: "duplicate", payload: item.payload, ...duplicateOf(sent) });
        return true;
      }
      // Older than a wake the bot already has (a notice behind a later wake of its run, a run's end behind a newer run's):
      // never sent; the newer wake told the bot of that turn. The newer wake's record, when it is the thread's, stands for
      // this one too (`covers`), keeping its payload and re-send clock; otherwise this one is recorded as superseded.
      const newer = staleBehind(item);
      if (newer) {
        logSkip("skip-stale", { bot: item.bot, threadId: item.threadId, status: item.payload.status, key: item.key, behind: newer });
        // Never over a record about something newer (a held pool or group end, a wake that already covers another key):
        // that one stands, and this wake, planned again while the thread still shows it, is dropped again.
        const rec = state.threads[item.threadId];
        // Its own record (a pool or group hold of it, a delivery given up on) is replaced, so the hold is let go. The thread's
        // state behind a newer wake of the same run (planned on every pass while the thread shows it) is covered by that
        // wake's record (`covers`: the record stands for it). An earlier run's end is not the thread's state, so nothing
        // plans it again: the newer record is left as it is.
        if (item.hidden || item.earlierEnd || !rec || rec.key === item.key) recordItem({ ...base, at: isoNow(), outcome: "superseded" });
        else if (!rec.covers && wakeId(rec.key, rec.status) === newer && runOfKey(rec.key) === runOfKey(item.key)) record(item.threadId, { ...rec, covers: item.key });
        return true;
      }
      // This completion was seen held for pending work after it was planned. Still held: wait
      // (left unrecorded, planned again once the work ends with the thread still completed). The
      // thread moved on (the work's end started the next run, or a follow-up stopped unstarted while it is
      // out): it is never sent, and the thread's next wake lists it. The work ended and the run right after this one
      // stopped unstarted and is the latest: nothing took this turn's place, so it is sent.
      if (!item.final && ctx.tasks.heldSeen.get(item.threadId)?.has(item.key) && current) {
        const holding = hasPendingHold(ctx.holding(current));
        if (item.key === `completed:${current.latestRunId}` && current.status === "completed") {
          if (holding) {
            log("hold-pending-work", { bot: item.bot, threadId: item.threadId, status: item.payload.status });
            return true;
          }
        } else if (holding || !isUnstartedEnd(current) || ctx.runOrdinal(current.latestRunId) !== ctx.runOrdinal(runOfKey(item.key)) + 1) {
          log("hold-pending-work", { bot: item.bot, threadId: item.threadId, status: item.payload.status, dropped: true });
          fold();
          // Behind a follow-up stopped unstarted, nothing has taken this turn's place yet: the record doesn't stand for
          // that stop (no `covers`), so the thread's latest state is still decided once the work ends.
          const { covers: _covers, ...uncovered } = base;
          recordItem({ ...(isUnstartedEnd(current) ? uncovered : base), at: isoNow(), outcome: "delegated-pending" });
          return true;
        }
      }
      // A follow-up is queued behind this completed (holdWhileQueued): it waits for that run, left unrecorded.
      const queuedUntil = queuedHoldUntil(item, current);
      if (queuedUntil !== null) {
        logSkip("hold-queued", { bot: item.bot, threadId: item.threadId, status: item.payload.status, until: new Date(queuedUntil).toISOString() });
        ctx.scheduleAt(queuedTimers, item.threadId, queuedUntil);
        return true;
      }
      // The thread moved on since this was planned: a run end or stall that is no longer its state (a queued
      // run started, the thread is busy again, the task's result started the next run, the task ended, or new
      // activity restarted a stall's window). Not sent: the next state's wake stands for it. Left unrecorded,
      // so a later stall of the same run still goes out. A run end looked up behind a newer run (planHiddenEnds)
      // and a final wake are never the thread's state, and an unwoken stall is checked against its own rule.
      if (current && isMovedOn(item, current)) {
        if (item.payload.status === STALLED_STATUS) log("skip-stalled-moved-on", { bot: item.bot, threadId: item.threadId, status: current.status });
        else {
          logSkip("skip-moved-on", { bot: item.bot, threadId: item.threadId, status: item.payload.status, now: current.status });
          fold();
        }
        return true;
      }
      // A turn the low-usage pause took over: its pause wake goes out instead (left unrecorded).
      if (ctx.pauseHeld.has(item.threadId) && item.payload.status !== PAUSED_STATUS && TERMINAL_RUN_STATUSES.has(runEndStatus(item.payload.status))) {
        log("skip-pause-pending", { bot: item.bot, threadId: item.threadId, status: item.payload.status });
        return true;
      }
      // The jobs ended (or the thread moved on) since this job-running wake was planned.
      if (item.payload.status === JOB_RUNNING_STATUS && !ctx.jobs.jobHoldActive(item.threadId, item.runId)) {
        log("skip-jobs-ended", { bot: item.bot, threadId: item.threadId, status: item.payload.status });
        return true;
      }
      // Same for a user who stepped in meanwhile: recorded as seen, so handback won't replay it.
      if (takeoverOn && HELD_STATES.has(deps.readTakeovers().threads[item.threadId]?.state)) {
        logSkip("skip-paused", { bot: item.bot, threadId: item.threadId, status: item.payload.status });
        recordItem({ ...base, at: isoNow(), outcome: "paused" });
        return true;
      }
      // Snoozed since it was planned (the latest snapshot shows it): held the same way, so unsnoozing won't replay it.
      if (ctx.isSnoozed(item.threadId)) {
        logSkip("skip-snoozed", { bot: item.bot, threadId: item.threadId, status: item.payload.status });
        recordItem({ ...base, at: isoNow(), outcome: "paused" });
        return true;
      }
      // A new user message is still being classified: decide nothing yet (left unrecorded, so it
      // is planned again once the check ends, then sent or held).
      if (takeoverOn && ctx.stepIn.checking(item.threadId)) {
        logSkip("skip-checking", { bot: item.bot, threadId: item.threadId, status: item.payload.status });
        return true;
      }
      // The bot started this run with --wait: it gets the result there, so don't wake it for it.
      const has = botHasIt(item);
      if (has === "waiting") {
        recheckAfterWait(item.threadId);
        return true;
      }
      if (has === "seen") {
        log("skip-seen-by-bot", { bot: item.bot, threadId: item.threadId, status: item.payload.status });
        recordItem({ ...base, at: isoNow(), outcome: "seen-by-bot" });
        return true;
      }
      // Background jobs of this turn still run (or are being looked for): left unrecorded, sent with
      // them once they end (or as job-running at the cap).
      if (ctx.jobs.heldForJobs(item, current)) return true;
      // An earlier run's end, the thread has moved on, and jobs it started still run: the newer run's
      // end is the wake (held for those jobs), so this one is recorded, not sent.
      const earlier = ctx.jobs.earlierRunJobCheck(item, current);
      if (earlier === "wait") return true;
      if (earlier === "drop") {
        log("hold-background-jobs", { bot: item.bot, threadId: item.threadId, status: item.payload.status, dropped: true });
        fold();
        recordItem({ ...base, at: isoNow(), outcome: "jobs-pending" });
        return true;
      }
      return false;
    };
    /**
     * After a skip on a settle that newly owes the thread its final wake: a pass plans it now (the poll would, later).
     * Not part of this delivery's promise: that pass's deliveries are its own.
     */
    const afterSettleSkip = () => {
      if (!skippedSettled || inFlight.has(item.threadId) || settlePassQueued) return;
      // One pass for every skip of this tick (several threads settled in one stream chunk).
      settlePassQueued = true;
      Promise.resolve().then(() => {
        settlePassQueued = false;
        void ctx.evaluate();
      });
    };
    /** afterFlight; the settle skip's pass only when afterFlight started none (nor another delivery) itself. */
    const afterFlightThenSettle = () => {
      const next = ctx.afterFlight(item.threadId, item.key);
      if (next === undefined) afterSettleSkip();
      return next;
    };
    if (settledNow()) return Promise.resolve().then(afterSettleSkip);
    // The thread's wake cap is full and this wake can't be held (cap.js defers): it waits for room, planned again then.
    if (ctx.cap.defers(item, item.payload.status)) {
      if (item.worktreeStall) ctx.worktreeStall.putBack(item);
      return Promise.resolve();
    }
    // A merge for this thread's PR is currently finishing (or waiting while the thread just settled): wait briefly so a
    // succeeded merge folds into this completed/final wake instead of sending two wakes (lib/watcher/merge-watch.js).
    const mergeDefer = !dryRun && ctx.mergeWake?.defers(item, { live: liveById.get(item.threadId), prUrls: recordedPrUrlsOf(item.threadId) });
    if (mergeDefer) {
      if (item.worktreeStall) ctx.worktreeStall.putBack(item);
      if (Number.isFinite(mergeDefer.untilMs)) ctx.scheduleAt(mergeDeferTimers, item.threadId, mergeDefer.untilMs);
      return Promise.resolve();
    }
    /** The ends folded into this wake (see folds.js), as of the POST; told once it is delivered. */
    let folded = [];
    const withFolded = (payload) => {
      // Gone stale since they were folded (the bot stopped, settled or archived the thread after them): not carried.
      ctx.folds.dropStale(item.threadId);
      folded = ctx.folds.forWake(item.threadId, item.key);
      return folded.length ? { ...payload, foldedEnds: withFoldedMessages(item.threadId, item.key, foldedEndsField(folded)) } : payload;
    };
    // A dry run checks a stall against the account's reset as a real one does (waitsForReset), before anything else.
    if (dryRun && item.payload.status === STALLED_STATUS && !item.final && !item.resetChecked && !settledNow()) {
      inFlight.add(item.threadId);
      return usageFor(item.threadId)
        .then((usage) => waitsForReset(item, usage))
        .catch(() => false)
        .finally(() => inFlight.delete(item.threadId))
        .then((waits) =>
          waits
            ? afterFlightThenSettle()
            : deliver({ ...item, resetChecked: true }).then(() => (queued.has(item.threadId) && !inFlight.has(item.threadId) ? afterFlightThenSettle() : undefined)),
        );
    }
    // A pending-work stall waits while processes in the thread's worktree still do something (holds-jobs.js stallWaits):
    // left unrecorded, its window starts over. A dry run checks it the same way before it logs the wake.
    const pendingStall = item.payload.status === STALLED_STATUS && !item.unwoken && !item.worktreeStall && !item.final;
    if (dryRun && pendingStall && !item.stallChecked) {
      // In flight while it looks (a pass meanwhile queues the thread's wake behind it, as for a real one).
      inFlight.add(item.threadId);
      return ctx.jobs
        .stallWaits(item.bot, item.threadId, liveById.get(item.threadId))
        .catch(() => false)
        .finally(() => inFlight.delete(item.threadId))
        // Not waiting: delivered as checked. A pass's wake queued behind the look is settled once (afterFlight), unless the
        // delivery took it already (a carried wake runs its own afterFlight).
        .then((waits) =>
          waits
            ? afterFlightThenSettle()
            : deliver({ ...item, stallChecked: true }).then(() => (queued.has(item.threadId) && !inFlight.has(item.threadId) ? afterFlightThenSettle() : undefined)),
        );
    }
    if (dryRun) {
      const fold = ctx.notices.foldFor(item, item.payload);
      if (fold) {
        foldNotice(fold, item.payload);
        return Promise.resolve();
      }
      if (ctx.cap.holds(item, item.payload)) {
        ctx.cap.hold(item, { ...base, at: isoNow(), payload: item.payload });
        return Promise.resolve();
      }
      const dryHold = ctx.groups.holds(item, item.payload);
      if (dryHold) {
        holdFor(dryHold, item.payload);
        return Promise.resolve();
      }
      const logDry = ({ payload, carried }) => {
        payload = ctx.cap.withCapped(item, payload);
        log("notify-dry-run", { payload: withHints(withFlags(item.threadId, payload, item.key)) });
        const now = isoNow();
        ctx.cap.note(item.threadId, item.bot, now);
        noteWoken(item.threadId, item.key, item.payload.status, now, payload);
        ctx.folds.clear(item.threadId, folded, item.key);
        recordItem({ ...base, at: now, outcome: "dry-run", payload, sentAt: now });
        ctx.groups.released(carried, now, item.threadId);
        stats.notified++;
      };
      if (!ctx.groups.carries(item)) {
        logDry({ payload: withFolded(item.payload), carried: [] });
        return Promise.resolve();
      }
      // A group's (or the pool's) held results are read first: in flight meanwhile (no pass plans it again), checked again after.
      inFlight.add(item.threadId);
      let dryCarried = [];
      return ctx.groups
        .withCarried(item, withFolded(item.payload))
        .then((g) => {
          dryCarried = g.carried;
          if (settledNow() || ctx.stepIn.handbackGenOf(item.threadId) !== gen) return;
          logDry(g);
        })
        .finally(() => {
          inFlight.delete(item.threadId);
          ctx.groups.unhold(dryCarried);
        })
        .then(afterFlightThenSettle);
    }
    inFlight.add(item.threadId);
    const foldable = Boolean(item.final || item.payload.status === "completed");
    if (foldable) inFlightFoldable.add(item.threadId);
    let postStartedAt = null;
    let sentPayload = item.payload;
    /** Succeeded merges folded into this wake (its own thread's first, then its wake group's), claimed before the POST. */
    let claimedMerges = [];
    /** The held group members and pooled ends this wake carries (groups.js withCarried): told once it is delivered. */
    let carried = [];
    const entry = findBotConfig(readConfig(), item.bot);
    return (pendingStall ? ctx.jobs.stallWaits(item.bot, item.threadId, liveById.get(item.threadId)) : Promise.resolve(false))
      .then((waits) => (waits ? null : usageFor(item.threadId).then(afterUsage)))
      .catch((e) => ({ ok: false, attempts: 0, error: e?.message ?? String(e) }))
      .then(afterPost)
      .finally(() => {
        inFlight.delete(item.threadId);
        inFlightFoldable.delete(item.threadId);
        ctx.groups.unhold(carried);
      })
      .then(afterFlightThenSettle);

    // Again just before the POST: the rest of a stream chunk (e.g. completion, then settle) is
    // applied between deliver() and this step, and more can happen while usage and the result are read.
    function afterUsage(usage) {
      // Handed back, or this run's state recorded (e.g. by a handback), while usage or the result was
      // read. An unwoken stall is about a turn whose record (if any) did not wake the bot: still wanted?
      const absorbed = () => {
        if (item.worktreeStall) {
          // Skip isCoveredBy (completed covers stalled), but keep handback protection: a stall
          // queued before a user stepped in must not post after the handback.
          if (ctx.stepIn.handbackGenOf(item.threadId) !== gen) {
            log("skip-absorbed", { bot: item.bot, threadId: item.threadId, status: item.payload.status });
            return true;
          }
          return false;
        }
        const rec = state.threads[item.threadId];
        // An overdue notice goes out over its own `folded` record (notices.js), and a group release over its own
        // `group-held` one (groups.js); anything recorded since stands.
        const ownFold =
          (item.overdue && rec?.outcome === "folded" && rec.key === item.key) ||
          (item.groupRelease && rec?.outcome === GROUP_HELD && rec.key === item.key) ||
          (item.poolRelease && rec?.outcome === POOL_HELD && rec.key === item.key) ||
          (item.capRelease && rec?.outcome === CAP_HELD && rec.key === item.key);
        // A final wake: once the bot heard of its end otherwise, or never will (planFinalWakes's own rule); a wake held
        // for the thread's pool, group, pending work or jobs is no telling.
        const gone = item.unwoken
          ? ctx.finals.unwokenStall(item.threadId, liveById.get(item.threadId), item.bot)?.key !== item.key
          : item.final
            ? ctx.finals.heard(item.threadId, item.key)
            : wokeFor(rec) && recordCovers(rec, item.key) && !ownFold;
        if (ctx.stepIn.handbackGenOf(item.threadId) === gen && !gone) return false;
        log("skip-absorbed", { bot: item.bot, threadId: item.threadId, status: item.payload.status });
        return true;
      };
      const send = (payload) => {
        // This watcher may have lost its lock while reading.
        if (settledNow() || absorbed() || !ctx.canSend()) return null;
        if (waitsForReset(item, usage)) return null;
        // A change to the resume started while usage was read: left unrecorded, planned again once it is done.
        if (limitChangeHolds(item.threadId, item.key, payload.status)) return null;
        // As of now: the resume may have been turned on or off while usage and the result were read.
        payload = withLimitResume(item.threadId, item.key, payload);
        // A turn that ended mid-step (nudgeEarlyEnd): nudged once instead of waking the bot; again, the bot is woken.
        const early = earlyEndOf(item, payload);
        if (early === "nudge") return nudge(payload).then((nudged) => (nudged ? null : sendOn({ ...payload, earlyEnd: true }, true)));
        if (early === "again") {
          const prior = state.nudges[item.threadId];
          payload = { ...payload, earlyEnd: true, nudged: { at: prior.at, runId: prior.runId } };
        } else if (early === "early") payload = { ...payload, earlyEnd: true };
        return sendOn(payload, false);
      };
      /** The rest of send: folds, the cap, a pool or group hold, then the POST. `recheck`: the last checks again first. */
      const sendOn = (payload, recheck) => {
        if (recheck && (settledNow() || absorbed() || !ctx.canSend())) return null;
        const fold = ctx.notices.foldFor(item, payload);
        if (fold) {
          foldNotice(fold, payload);
          return null;
        }
        // The thread has sent its fill of wakes for the window (cap.js): held, and the latest held goes out when it ends.
        if (ctx.cap.holds(item, payload)) {
          if (ctx.stepIn.handbackGenOf(item.threadId) === gen) {
            setRoundsFailed(item.threadId, item.key, 0);
            ctx.cap.hold(item, { ...base, at: isoNow(), payload });
          }
          return null;
        }
        const hold = ctx.groups.holds(item, payload);
        if (hold) {
          holdFor(hold, payload);
          return null;
        }
        payload = ctx.cap.withCapped(item, withFolded(payload));
        const postNow = (out) => {
          // Recorded without `usage` or any folded `merge` block: a re-send reads usage fresh and never repeats a merge.
          sentPayload = out;
          let wire = out;
          // Fold any succeeded pending merge for this thread into this wake instead of sending a separate merge-result.
          if (foldable && ctx.mergeWake) {
            const own = ctx.mergeWake.claimForThread(item.threadId, item.bot, out, recordedPrUrlsOf(item.threadId)) ?? null;
            if (own) wire = { ...out, merge: own.merge };
            claimedMerges = own ? [own] : [];
            // A wake group that folds its merges (groupMerges): every member's finished merge rides in the group's own wake
            // (`group.complete`, whose hint names them), never in a member's question or other wake about itself.
            const groupDone = out.group?.complete === true;
            const group = groupDone && ctx.wakePolicyFor(item.bot)?.groupMerges === true && typeof ctx.mergeWake.claimAllForThread === "function" ? ctx.groups.groupOf(item.threadId) : null;
            if (group) {
              for (const id of group.others) claimedMerges.push(...ctx.mergeWake.claimAllForThread(id, item.bot, recordedPrUrlsOf(id)));
              if (claimedMerges.length) wire = { ...wire, merges: claimedMerges.map((c) => c.merge) };
            }
          }
          postStartedAt = isoNow();
          skipLogged.delete(item.threadId);
          return post(
            entry,
            withUsage(withFlags(item.threadId, wire, item.key), usage),
            claimedMerges.length ? { atMostOnce: true, shouldStop: () => !ctx.canSend() } : undefined,
          );
        };
        if (!ctx.groups.carries(item)) return postNow(payload);
        // In a wake group: the other members' state, and the held ones' results, go with it; so do the bot's
        // pool-held ends.
        return ctx.groups.withCarried(item, payload).then((g) => {
          // Held as carried until this delivery ends (the finally below), whatever happens now.
          carried = g.carried;
          if (settledNow() || absorbed() || !ctx.canSend()) return null;
          return postNow(g.payload);
        });
      };
      if (settledNow()) return null;
      const withJobsItem = { ...item, payload: ctx.jobs.withJobs(item) };
      // A question or approval has no result block: the thread's PR status goes on it as `pr` (wake-blocks.js withThreadPr).
      if (item.payload.status === APPROVAL_STATUS) return Promise.resolve(withApproval(withJobsItem)).then((p) => withThreadPr(item, p)).then(send);
      if (item.payload.status === QUESTION_STATUS) return Promise.resolve(withQuestion(withJobsItem)).then((p) => withThreadPr(item, p)).then(send);
      if (!wantsResult(item.payload.status)) return send(withJobsItem.payload);
      return withResult(withJobsItem).then(send);
    }

    function afterPost(res) {
      if (res === null) {
        for (const c of claimedMerges) ctx.mergeWake.failed(c, { permanent: false, uncertain: false });
        return;
      }
      log(res.ok ? "notified" : "notify-failed", {
        bot: item.bot,
        threadId: item.threadId,
        status: item.payload.status,
        ...(item.final ? { final: true } : {}),
        http: res.status ?? null,
        attempts: res.attempts,
        ...(res.ok ? {} : { error: res.error, permanent: Boolean(res.permanent) }),
      });
      if (!res.ok && claimedMerges.length && res?.uncertain) {
        // A folded wake lost its response (even if a later retry failed permanently): never retry the thread wake
        // without its `merge` block (which would generate a new OpenBot delivery ID or omit the merge), and record
        // the merge as uncertain (preserving `--restart-watcher`).
        setRoundsFailed(item.threadId, item.key, 0);
        if (item.final) ctx.folds.clear(item.threadId, folded, item.key);
        recordUnlessHandedBack({ ...base, at: isoNow(), outcome: "failed" });
        for (const c of claimedMerges) ctx.mergeWake.failed(c, { permanent: Boolean(res?.permanent), uncertain: true });
        return;
      }
      if (res.ok || res.permanent) {
        setRoundsFailed(item.threadId, item.key, 0);
        // Before the record, whose write is immediate: a restart must not attach them to another wake, nor send it again.
        if (res.ok) noteWoken(item.threadId, item.key, item.payload.status, postStartedAt, sentPayload);
        // Counted for the thread's wake cap before the record, whose write is immediate: a restart keeps the count.
        if (res.ok) ctx.cap.note(item.threadId, item.bot, postStartedAt);
        // Told; or a final wake refused for good, which is never tried again, nor are the ends it carried.
        if (res.ok || item.final) ctx.folds.clear(item.threadId, folded, item.key);
        recordUnlessHandedBack({
          ...base,
          at: isoNow(),
          outcome: res.ok ? "notified" : rejectedOutcome(res),
          ...(res.ok ? { payload: sentPayload, sentAt: postStartedAt } : {}),
        });
        if (res.ok) {
          ctx.groups.released(carried, postStartedAt, item.threadId);
          for (const c of claimedMerges) ctx.mergeWake.delivered(c);
          // The bot has heard from the thread again: a later early end is nudged afresh.
          if (state.nudges[item.threadId]) {
            delete state.nudges[item.threadId];
            schedulePersist();
          }
          stats.notified++;
        } else {
          for (const c of claimedMerges) ctx.mergeWake.failed(c, { permanent: true });
        }
        return;
      }
      for (const c of claimedMerges) ctx.mergeWake.failed(c, { permanent: false, uncertain: Boolean(res?.uncertain) });
      const rounds = roundsFailed(item.threadId, item.key) + 1;
      if (rounds >= MAX_DELIVERY_ROUNDS) {
        setRoundsFailed(item.threadId, item.key, 0);
        log("notify-gave-up", { bot: item.bot, threadId: item.threadId, status: item.payload.status, rounds });
        // A final wake is never tried again, nor are the ends it carried (a settled thread gets no other wake).
        if (item.final) ctx.folds.clear(item.threadId, folded, item.key);
        recordUnlessHandedBack({ ...base, at: isoNow(), outcome: "failed" });
      } else {
        // Left unrecorded: the next poll retries.
        setRoundsFailed(item.threadId, item.key, rounds);
      }
    }
  }

  /** Drop what is kept for threads that are gone (see pruneThreadCaches). */
  function pruneDelivery(gone, idOf) {
    for (const map of [skipLogged, failedRounds, queuedTimers]) for (const id of [...map.keys()]) if (gone(id)) map.delete(id);
    for (const id of Object.keys(state.nudges)) {
      if (!gone(id)) continue;
      delete state.nudges[id];
      schedulePersist();
    }
    for (const id of [...mergeDeferTimers.keys()]) if (gone(id)) mergeDeferTimers.delete(id);
    ctx.mergeWake?.prune?.(gone);
    prune(gone, idOf);
  }

  const isFoldableInFlight = (threadId) => inFlightFoldable.has(threadId);

  return { usageFor, withResult, withApproval, withThreadPr, noteListed, withFlags, withFoldedMessages, record, endedUnstarted, botHasIt, deliver, wasWoken, toldOfRun, toldOfEnd, toldByUnwokenStall, noteWoken, logSkip, resetSkipLog, isFoldableInFlight, prune: pruneDelivery };
}
