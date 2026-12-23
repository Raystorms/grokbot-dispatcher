import { recordCovers } from "./planning.js";
import { wakeId } from "../../wake/payload.js";
import {
  APPROVAL_STATUS,
  IDLE_UNSETTLED_STATUS,
  JOB_RUNNING_STATUS,
  LIMIT_STATUS,
  PAUSED_STATUS,
  QUESTION_STATUS,
  STALLED_STATUS,
} from "../../wake/statuses.js";
import { TERMINAL_RUN_STATUSES } from "../../wake/run-status.js";
import { WOKEN_PER_THREAD_MAX } from "./constants.js";
import { runEndStatus, runOfKey, statusOfKey } from "./runs.js";
import { quietFold } from "../../wake/hints.js";
import { GROUP_RELEASED, POOL_RELEASED } from "./groups.js";
import { STALE_DROPPED } from "./stale.js";
import { READ_BY_BOT } from "./reads.js";

/** Record outcomes that told the bot of the state recorded (see toldOfRun). */
const TOLD_OUTCOMES = new Set(["notified", "dry-run", "duplicate", "seen-by-bot", "superseded", STALE_DROPPED, "request-gone", GROUP_RELEASED, POOL_RELEASED, READ_BY_BOT]);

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

/**
 * The wake ledger: which wakes went out to the bot for each thread, and what the bot was told by them. At most one wake
 * per (thread, run, status) ever goes out (see wakeId): the wakes sent are kept in the state file (`woken`), so a restart
 * or a reboot sends none of them again; only a re-send may repeat one. Also the delivery rounds failed so far for each
 * wake not yet sent (kept in memory only). Delivery writes it, as do groups.js (a released pool or group's wakes),
 * resends.js (the approvals a re-send listed) and retire.js (a settled thread's entries); the rest of the core reads it.
 *
 * - wasWoken, toldOfRun, toldOfEnd, toldByUnwokenStall, staleBehind, runsWokenWith: what went out and what it told.
 * - noteWoken, noteListed, noteResends: a wake sent, the approvals it listed, a re-send's count.
 * - roundsFailed, setRoundsFailed: a wake's failed delivery rounds.
 * - entriesOf, adopt, unadopt: a thread's entries as a whole, as a settled thread's record carries them (retire.js).
 * @param {object} ctx the core's shared context
 */
export function createWokenLedger(ctx) {
  const { deps, state, schedulePersist } = ctx;
  /**
   * threadId -> wakeId -> { sentAt, resends }: a wake sent for it (its POST started) and its re-sends so far, oldest
   * first, at most WOKEN_PER_THREAD_MAX per thread. Kept in the state file (`woken`, written with the wake's record),
   * so it outlives this watcher; dropped with the thread's other state once it is gone (evaluate.js).
   */
  state.woken ??= {};
  const woken = state.woken;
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

  /** A re-send of a wake this watcher sent was recorded: a `duplicate` of it later carries on from this count. */
  function noteResends(threadId, key, status, resends) {
    const note = resends ? wasWoken(threadId, key, status) : null;
    if (note) note.resends = Math.max(note.resends, resends);
  }

  /** What each wake sent for the thread with `status` was about (its wakeId before the `|`: a run, or a request). */
  const runsWokenWith = (threadId, status) =>
    Object.keys(woken[threadId] ?? {})
      .filter((id) => id.endsWith(`|${status}`))
      .map((id) => id.slice(0, id.lastIndexOf("|")));

  /**
   * The bot was told that run `runId` ended: a wake about that run went out to it (`woken`: its end, a stall, a
   * pause, a job-running or idle reminder, by this watcher or an earlier one), the thread's record is one (sent,
   * a duplicate of one sent, or seen in the bot's `--wait`), or a bot's `--wait` returned that run's end while no
   * watcher looked (its sent log's `seen`, read last: it reads files). A delivery given up on, or one never sent, is no
   * telling; the state a claim showed the bot is (`claimed`, claims.js). A notice folded on purpose (`folded`: a compaction's end, a limit or pause the thread resumes from, notices.js)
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
    if (rec && (TOLD_OUTCOMES.has(rec.outcome) || rec.claimed || quietFolded)) {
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

  /** The thread's entries (`wakeId -> entry`), as kept: a settled thread's record carries them (retire.js). Else undefined. */
  const entriesOf = (threadId) => woken[threadId];
  /** A thread back from the settled section: its record's entries, unless it has its own already. */
  function adopt(threadId, entries) {
    if (entries && typeof entries === "object" && !woken[threadId]) woken[threadId] = entries;
  }
  /** Undo adopt: the thread's entries are dropped if they are still those `entries`. */
  function unadopt(threadId, entries) {
    if (entries && woken[threadId] === entries) delete woken[threadId];
  }

  /** Drop the failed rounds of threads gone from the snapshot (the state file's `woken` is pruned with the rest, evaluate.js). */
  function prune(gone) {
    for (const id of [...failedRounds.keys()]) if (gone(id)) failedRounds.delete(id);
  }

  return {
    wasWoken,
    toldOfRun,
    toldOfEnd,
    toldByUnwokenStall,
    staleBehind,
    runsWokenWith,
    noteWoken,
    noteListed,
    noteResends,
    roundsFailed,
    setRoundsFailed,
    entriesOf,
    adopt,
    unadopt,
    prune,
  };
}
