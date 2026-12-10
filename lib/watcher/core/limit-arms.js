import { isShellThreadSettled } from "../../shell-thread.js";
import { LIMIT_STATUS } from "../../wake/statuses.js";
import { isLimitStopped, limitAutoResumeArmed } from "../../wake/run-status.js";
import { MAX_DELIVERY_ROUNDS, USER_RECHECK_MS } from "./constants.js";
import { runOfKey } from "./runs.js";
import { ARMED } from "../../usage/pause/policy.js";

/** Refusals of the default arm about the thread itself: final for the run. */
const ARM_REFUSALS = new Set(["not-limited", "no-reset-time", "moved-on", "already-set"]);
/** After a change of the watcher's lands, T3's shell is given this long to show it before it is acted on again. */
const ARM_SETTLE_MS = 60_000;
/** At most this many corrections (a disarm, or an arm again) per run: never a fight with someone else's changes. */
const MAX_CORRECTIONS = 3;

/**
 * Limit auto-resume (on with `deps.armLimitResume`): a thread whose latest run stopped on the account's
 * usage limit is armed to resume at the reset, once per run, before its `limit` wake goes out, which then
 * says `autoResume` and `resumeAt`. Kept per run in the state file (`limitArms`). See createWatcherCore
 * (lib/watcher/core/index.js) for when a thread is not armed.
 * @param {object} ctx the core's shared context
 */
export function createLimitArms(ctx) {
  const { deps, state, log, liveById, nowMs, isoNow, schedulePersist, persistNow, dryRun } = ctx;
  const armOn = typeof deps.armLimitResume === "function";
  /** Would-be changes a dry run has logged (`threadId|runId|kind`). */
  const dryRunLimitLogged = new Set();
  /** threadId -> the run whose arm (or disarm) is being sent */
  const armInFlight = new Map();

  /** The run's record (kept in the state file, `limitArms`), or removed with null. */
  function setLimitArm(threadId, entry) {
    if (entry) (state.limitArms ??= {})[threadId] = entry;
    else if (state.limitArms?.[threadId]) {
      delete state.limitArms[threadId];
      if (!Object.keys(state.limitArms).length) delete state.limitArms;
    } else return;
    // At once: a change is kept before it goes out (see sendLimitChange).
    persistNow();
  }

  function readOptOuts() {
    try {
      return deps.readAutoResumeOptOuts ? deps.readAutoResumeOptOuts() : {};
    } catch {
      return null;
    }
  }
  /** true / false, or null when the opt-outs can't be read. */
  const optedOut = (threadId) => {
    const o = readOptOuts();
    return o === null ? null : Boolean(o[threadId]?.off);
  };

  /**
   * Keep each limit-stopped thread's resume where its opt-out says, against T3's shell, every pass:
   * - opted in, nothing set for the run: armed (the default; once, retried on failure);
   * - opted out, T3 shows it armed after the watcher sent an arm for the run (one that landed late,
   *   after a timeout, a cancelled retry or a restart): turned off;
   * - opted in, T3 shows it off after the watcher sent a disarm for the run (landed after the opt-in): armed again.
   * Whether the watcher ever sent an arm or a disarm for the run is kept (`sentArm`, `sentDisarm`) before it
   * goes out, so a late landing is caught whatever happened in between. A recovery set by anyone else (the
   * user in T3's app, T3's own settings) is otherwise left alone.
   * @returns {Set<string>} threads whose limit wake waits for a change being sent (or about to be retried)
   */
  function planLimitArms(tracked, takeovers) {
    const hold = new Set();
    if (!armOn) return hold;
    let optOuts;
    for (const { bot, threadId } of tracked) {
      const live = liveById.get(threadId);
      if (!live) continue;
      const flying = armInFlight.get(threadId);
      if (flying !== undefined) {
        // Only a limit stop waits for it (that run's, or a newer run's, armed once this one is done): a newer run's
        // other states (a follow-up's question, say) go out as usual.
        if (isLimitStopped(live)) hold.add(threadId);
        continue;
      }
      if (live.deletedAt || !isLimitStopped(live)) {
        // Moved on (resumed, followed up, deleted): a later limit stop is a new run.
        setLimitArm(threadId, null);
        continue;
      }
      if (isShellThreadSettled(live)) continue;
      const runId = live.latestRunId;
      const rec = state.limitArms?.[threadId]?.runId === runId ? state.limitArms[threadId] : null;
      if (optOuts === undefined) {
        optOuts = readOptOuts();
        if (optOuts === null) log("auto-resume-optouts-unreadable", {});
      }
      if (optOuts === null) continue;
      const off = Boolean(optOuts[threadId]?.off);
      const now = limitResumeNow(live, rec);
      const resetAt = live.usageLimitResetAt;
      // Snoozed counts too (wakesHeld): nothing is armed for a thread on hold.
      const userHas = ctx.wakesHeld(takeovers, threadId) || ctx.stepIn.heldByUser(threadId);
      const mayCorrect = (rec?.corrections ?? 0) < MAX_CORRECTIONS && (rec?.correctionFails ?? 0) < MAX_DELIVERY_ROUNDS;
      let kind = null;
      if (off) {
        if (now.armed && rec?.sentArm && mayCorrect) kind = "disarm";
      } else if (now.set) {
        if (!now.armed && rec?.sentDisarm && mayCorrect && !userHas) kind = "rearm";
      } else if (!rec?.ack && !rec?.refused && (rec?.fails ?? 0) < MAX_DELIVERY_ROUNDS) {
        // The default arm. Nothing T3 could arm: no reset time, or a question or approval waiting (that wakes the
        // bot as usual). Not while the user has the thread (or a message of theirs is still being classified), or
        // the low-usage pause resumes it itself: looked at again on a later pass.
        if (typeof resetAt === "string" && resetAt && !live.pendingRuntimeRequest?.id && !userHas && (!state.pauses?.[threadId] || state.pauses[threadId].phase === ARMED)) kind = "arm";
      }
      if (!kind) continue;
      if (dryRun) {
        // Logged once per run, kept in memory only: a real watcher on the same state later still arms it.
        const key = `${threadId}|${runId}|${kind}`;
        if (!dryRunLimitLogged.has(key)) {
          dryRunLimitLogged.add(key);
          log("auto-resume-dry-run", { bot, threadId, runId, resetAt, change: kind });
        }
        continue;
      }
      if (!ctx.canSend()) continue;
      hold.add(threadId);
      // A retry of the same change waits out its backoff (another change goes out at once).
      if (rec?.change === kind && nowMs() < (rec.notBefore ?? 0)) continue;
      sendLimitChange(bot, threadId, kind, rec ?? { runId, resetAt });
    }
    return hold;
  }

  /**
   * Whether the run is set to resume (`set`: something is set for it; `armed`: to resume), as best known: the
   * watcher's last change that landed while T3's shell doesn't show a recovery for the run, or for ARM_SETTLE_MS
   * after it landed (the shell may still show the value before it); else T3's shell.
   */
  function limitResumeNow(live, rec) {
    const shellSet = live.limitRecovery?.runId === live.latestRunId;
    // Only while the shell has shown no change of the run's recovery since (the watcher's own showing up, or
    // anyone else's): from then on the shell tells.
    if (rec) noteLimitShell(live, rec);
    // At most ARM_SETTLE_MS after it landed: past that the shell tells, whatever it shows.
    const trustAck = (rec?.ack === "arm" || rec?.ack === "disarm") && !rec.ackMoved && nowMs() < (rec.settleUntil ?? 0);
    if (trustAck) return { set: true, armed: rec.ack === "arm" };
    return { set: shellSet, armed: limitAutoResumeArmed(live) };
  }

  /**
   * The shell shows the run's recovery changed from what it showed before the watcher's last change: from here
   * on the shell tells, even if it goes back to what it showed before. Noted on every shell version applied.
   */
  function noteLimitShell(live, rec = state.limitArms?.[live?.id]) {
    if (!rec || rec.runId !== live?.latestRunId) return;
    const now = recoveryKey(live);
    let changed = false;
    // The change out (or last sent): from the moment it is sent (`shellBefore` is kept then), not only once answered.
    if (Object.prototype.hasOwnProperty.call(rec, "shellBefore") && !rec.shellMoved && now !== (rec.shellBefore ?? null)) {
      rec.shellMoved = true;
      changed = true;
    }
    // The last change that landed.
    if (rec.ack && !rec.ackMoved && now !== (rec.ackShellBefore ?? null)) {
      rec.ackMoved = true;
      changed = true;
    }
    if (changed) schedulePersist();
  }

  /** The run's recovery as T3's shell shows it, comparable (null: none for the run). */
  function recoveryKey(live) {
    const r = live?.limitRecovery;
    return r && r.runId === live.latestRunId ? JSON.stringify([r.runId, r.resetAt ?? null, Boolean(r.autoResume)]) : null;
  }

  /**
   * A limit wake for the thread's latest run while a change to its resume is being sent or retried: it waits for
   * it (planned again once the change is done; an earlier run's limit wake, a hidden end, never waits).
   */
  const limitChangeHolds = (threadId, key, status) =>
    status === LIMIT_STATUS &&
    runOfKey(key) === liveById.get(threadId)?.latestRunId &&
    (armInFlight.get(threadId) === runOfKey(key) || ctx.armHeld.has(threadId));

  /** Send one change: "arm" (the default: only over nothing set for the run), "rearm" or "disarm". */
  function sendLimitChange(bot, threadId, kind, rec) {
    const { runId } = rec;
    const disarm = kind === "disarm";
    const update = (fields) => setLimitArm(threadId, { ...(state.limitArms?.[threadId]?.runId === runId ? state.limitArms[threadId] : rec), ...fields, at: isoNow() });
    // Kept before it goes out: if it lands late (or the watcher restarts), the next passes still know it may have.
    update({
      // What the shell showed before this change: the watcher's own ack stands for "now" only until that changes.
      shellBefore: recoveryKey(liveById.get(threadId)),
      shellMoved: false,
      ...(disarm ? { sentDisarm: true } : { sentArm: true }),
      change: kind,
    });
    armInFlight.set(threadId, runId);
    // Checked again right before it goes out: only while this watcher owns sending, the opt-out still says so,
    // and (an arm) the user doesn't have the thread and it isn't snoozed (the backend's recheck reads it fresh too).
    const stillWanted = disarm
      ? () => ctx.canSend() && optedOut(threadId) === true
      : () => ctx.canSend() && optedOut(threadId) === false && !ctx.stepIn.heldByUser(threadId) && !ctx.isSnoozed(threadId);
    Promise.resolve()
      .then(() => deps.armLimitResume(threadId, disarm ? { off: true, runId, stillWanted } : { runId, onlyIfUnset: kind === "arm", stillWanted }))
      .then(
        (res) => {
          log(disarm ? "auto-resume-disarmed" : "auto-resume-armed", { bot, threadId, runId, change: kind });
          const cur = state.limitArms?.[threadId]?.runId === runId ? state.limitArms[threadId] : rec;
          update({
            ack: disarm ? "disarm" : "arm",
            // The ack's own view: what the shell showed before it was sent, and whether it changed since. Kept apart
            // from a later change's, so one that fails never brings back an ack the shell has contradicted.
            ackShellBefore: cur.shellBefore ?? null,
            ackMoved: Boolean(cur.shellMoved),
            ...(typeof res?.resetAt === "string" ? { resetAt: res.resetAt } : {}),
            // Counted only on a successful send: cancelled attempts don't use up the correction budget.
            ...(kind !== "arm" ? { corrections: (cur.corrections ?? 0) + 1 } : {}),
            ...(kind === "arm" ? { fails: 0 } : { correctionFails: 0 }),
            notBefore: null,
            settleUntil: nowMs() + ARM_SETTLE_MS,
          });
          deps.later?.(ARM_SETTLE_MS + 50, () => ctx.evaluate());
        },
        (e) => {
          const code = e?.code ?? null;
          if (code === "cancelled") {
            // Not sent (opted the other way, the user has the thread, or no longer the sending watcher): looked at again.
            update({ notBefore: nowMs() + USER_RECHECK_MS });
            deps.later?.(USER_RECHECK_MS, () => ctx.evaluate());
            return;
          }
          if (ARM_REFUSALS.has(code) || (disarm && code === "not-limited")) {
            log("auto-resume-skipped", { bot, threadId, runId, change: kind, reason: code });
            if (kind === "arm") update({ refused: code });
            return;
          }
          // Counted apart: failed default arms never use up the corrections of an arm that lands late.
          const field = kind === "arm" ? "fails" : "correctionFails";
          const n = (state.limitArms?.[threadId]?.[field] ?? 0) + 1;
          log("auto-resume-failed", { bot, threadId, runId, change: kind, attempt: n, error: e?.message ?? String(e) });
          // Given up after MAX_DELIVERY_ROUNDS failures: the wake goes out as T3 shows it.
          update({ [field]: n, notBefore: nowMs() + USER_RECHECK_MS });
          deps.later?.(USER_RECHECK_MS, () => ctx.evaluate());
        },
      )
      .finally(() => {
        armInFlight.delete(threadId);
        ctx.evaluate();
      });
  }

  /**
   * A limit wake says whether the thread resumes at the reset, and when (`resumeAt`), as of right before it is
   * posted (a re-send included). For the thread's latest run: T3's shell once it shows a recovery for the run,
   * until then the watcher's own arm of it. An earlier run's (a hidden end): as it was built.
   */
  function withLimitResume(threadId, key, payload) {
    if (payload?.status !== LIMIT_STATUS) return payload;
    const runId = runOfKey(key);
    const live = liveById.get(threadId);
    let autoResume = Boolean(payload.autoResume);
    if (live && live.latestRunId === runId) {
      const arm = state.limitArms?.[threadId]?.runId === runId ? state.limitArms[threadId] : null;
      const now = limitResumeNow(live, arm);
      autoResume = now.armed && (live.limitRecovery?.runId === runId || arm?.resetAt === payload.resetAt);
    }
    return { ...payload, autoResume, resumeAt: autoResume ? (payload.resetAt ?? null) : null };
  }

  /** Drop the dry-run log de-duplication of threads that are gone or settled (see pruneThreadCaches). */
  function prune(gone, idOf) {
    for (const key of [...dryRunLimitLogged]) {
      const id = idOf(key);
      if (gone(id) || isShellThreadSettled(liveById.get(id))) dryRunLimitLogged.delete(key);
    }
  }

  return { planLimitArms, limitChangeHolds, withLimitResume, noteLimitShell, prune };
}
