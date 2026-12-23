import { buildNotifyPayload } from "../../wake/payload.js";
import { STALLED_STATUS } from "../../wake/statuses.js";
import { endedBeforeClaim } from "./claims.js";
import { DEFAULT_WORKTREE_STALL_MS, WORKTREE_CHECK_CONCURRENCY, WORKTREE_LONG_RUNNING_SEC } from "./constants.js";
import { workWaitUntilMs } from "./waits.js";

/** Record outcomes of a stall that went out (or stands for one that did). */
const SENT_OUTCOMES = new Set(["notified", "dry-run", "duplicate", "seen-by-bot"]);

/**
 * Worktree stall detection: after the thread has been `completed` with a worktree for
 * `worktreeStallMs`, check for uncommitted changes and a long-running process inside the worktree.
 * If both are found, wake the bot as `stalled` with the process info. Unlike the pending-work
 * stall, this fires AFTER `completed` has already been sent: it is a follow-up alert, not a
 * replacement. The wake carries `worktreeDirty: true` and `stalledProcess: { pid, cmd, elapsedMin }`. Not while the
 * thread is in a deliberate wait (waits.js: checked once its end plus the window has passed), and a timed `sleep`
 * process whose end is still ahead is no long-running process.
 *
 * Only the threads the pass is given (the active ones: a settled thread is in the Settled section, retire.js), and
 * not an archived one. Each run is checked once: what the check decided, a stall or nothing found, is kept in the
 * state file (`worktreeStalls`), so a restart checks only runs it hasn't decided, and one whose stall wake never
 * reached the bot (a delivery that failed); a check that failed is tried again
 * after a restart. At most WORKTREE_CHECK_CONCURRENCY checks run at once; the rest start as those end. The backend
 * shares one process-table scan among the checks of a pass (lib/worktree/signals.js).
 *
 * On when `deps.worktreeSignals` is given (lib/watcher/runtime.js injects it from the backend).
 * @param {object} ctx the core's shared context
 */
export function createWorktreeStall(ctx) {
  const { deps, state, log, liveById, nowMs, isoNow, schedulePersist } = ctx;
  const on = typeof deps.worktreeSignals === "function";

  /** threadId -> scheduled check due time (for ctx.scheduleAt deduplication). */
  const timers = new Map();
  /**
   * threadId -> async check result:
   *   undefined = not yet started or in progress
   *   false     = checked, no stall conditions
   *   { runId, stalledProcess } = stall conditions found
   */
  const results = new Map();
  /** threadId -> true while an async check is running. */
  const scanning = new Set();

  state.worktreeStalls ??= {};
  /**
   * A stall wake that never reached the bot (its delivery failed or was given up on: not among the wakes sent, nor
   * recorded as sent) is decided again after a restart: one more try per restart, never a loop. Anything else decided
   * stays decided, and the wake ledger (woken.js) keeps a restart from sending one that went out. Run once, as the
   * core starts (index.js), before any pass.
   */
  function forgetUnsent() {
    for (const [threadId, d] of Object.entries(state.worktreeStalls)) {
      if (!d?.sentAt) continue;
      const key = `${STALLED_STATUS}:${d.runId}`;
      const rec = state.threads?.[threadId];
      const sent = Boolean(ctx.woken.wasWoken(threadId, key, STALLED_STATUS)) || (rec?.key === key && SENT_OUTCOMES.has(rec.outcome));
      if (!sent) delete state.worktreeStalls[threadId];
    }
  }

  function startCheck(threadId, live) {
    scanning.add(threadId);
    const runId = live.latestRunId;
    Promise.resolve()
      .then(() => deps.worktreeSignals(live))
      .then((signals) => {
        const cur = liveById.get(threadId);
        if (!cur || cur.latestRunId !== runId) return; // thread moved on while we scanned
        // The backend can't tell (no git, wrong platform): not kept, so a restart may look again.
        if (!signals) {
          results.set(threadId, { runId, stall: false });
          return;
        }
        // A timed wait (`sleep 1800`) whose end is still ahead is no hang: it is waiting on purpose (waits.js). What runs
        // after it (`sleep 3600 && ./deploy.sh`) may hang, so the run is looked at again once the latest one ends.
        const sleepEnd = (p) => workWaitUntilMs(p.cmd, nowMs() - p.elapsedSec * 1000) + ctx.worktreeStallMs;
        const longRunning = signals.dirty ? (signals.processes ?? []).filter((p) => p.elapsedSec >= WORKTREE_LONG_RUNNING_SEC) : [];
        const long = longRunning.filter((p) => !(sleepEnd(p) > nowMs()));
        const recheckAt = Math.max(...longRunning.map(sleepEnd).filter((t) => t > nowMs()));
        if (!long.length && recheckAt > nowMs()) {
          // Not decided (nor kept): checked afresh when the sleep is over.
          results.set(threadId, { runId, stall: false, recheckAt });
          return;
        }
        if (!long.length) {
          // Nothing found for this run: kept, so no restart checks it again until the thread has a new run.
          results.set(threadId, { runId, stall: false });
          state.worktreeStalls[threadId] = { runId, clean: true, checkedAt: isoNow() };
          schedulePersist();
          return;
        }
        const stalledProcess = long.reduce((a, b) => (b.elapsedSec > a.elapsedSec ? b : a));
        log("stall-worktree-found", {
          threadId, runId,
          pid: stalledProcess.pid,
          cmd: stalledProcess.cmd.slice(0, 80),
          elapsedMin: Math.max(1, Math.round(stalledProcess.elapsedSec / 60)),
        });
        results.set(threadId, { runId, stalledProcess });
      })
      .catch((e) => {
        log("stall-worktree-check-failed", { threadId, error: e?.message ?? String(e) });
        results.set(threadId, { runId, stall: false });
      })
      .finally(() => {
        scanning.delete(threadId);
        ctx.evaluate();
      });
  }

  /**
   * Plan stalled wakes for threads whose worktree scan found stall conditions.
   * Returns items for the evaluate `extra` list (sent after the completed wake).
   */
  function maintainWorktreeStalls(tracked, config) {
    if (!on) return [];
    const out = [];
    const now = nowMs();

    for (const { bot, threadId } of tracked) {
      const live = liveById.get(threadId);

      if (!live || live.deletedAt || live.archivedAt != null || live.status !== "completed" || !live.worktreePath) {
        results.delete(threadId);
        timers.delete(threadId);
        continue;
      }

      // Already sent, or decided (nothing found), for this run: persisted, so a restart neither re-sends nor re-checks.
      // One that ended before the bot claimed the thread is not its to hear of.
      if (state.worktreeStalls[threadId]?.runId === live.latestRunId || endedBeforeClaim(ctx, threadId, live.latestRunCompletedAt)) continue;

      // Clear a stale result from a previous run of this thread (including negative results).
      const existing = results.get(threadId);
      if (existing !== undefined && existing.runId !== live.latestRunId) {
        results.delete(threadId);
      }

      const result = results.get(threadId);
      // In a deliberate wait (waits.js): nothing is checked or sent before its end plus the window.
      const waitUntil = ctx.waits.until(live);
      const waitDue = Number.isFinite(waitUntil) ? waitUntil + ctx.worktreeStallMs : NaN;
      if (waitDue > now) {
        // What a check found before the wait may be long gone by its end: looked at afresh then.
        if (result?.stalledProcess) results.delete(threadId);
        ctx.scheduleAt(timers, threadId, waitDue);
        continue;
      }

      // Only sleeping processes found: looked at again once the latest sleep is over.
      if (result?.recheckAt) {
        if (result.recheckAt > now) {
          ctx.scheduleAt(timers, threadId, result.recheckAt);
          continue;
        }
        results.delete(threadId);
        if (!scanning.has(threadId) && scanning.size < WORKTREE_CHECK_CONCURRENCY) startCheck(threadId, live);
        continue;
      }

      if (result !== undefined) {
        if (!result.stalledProcess) continue; // Checked, no stall conditions.

        // Only push the stall wake after the completed wake for this run is recorded.
        // Prevents the stall from entering `extra` in the same pass as the completed wake
        // (where extraFor would suppress the completed from `send`), and prevents consuming
        // the result while the completed delivery is still in-flight.
        // Or after this stall's own record, when its delivery was given up on (the retry after a restart, above).
        const rec = state.threads[threadId];
        const failedStall = rec?.key === `${STALLED_STATUS}:${live.latestRunId}` && rec.outcome === "failed";
        if (rec?.key !== `completed:${live.latestRunId}` && !failedStall) continue;
        // Another wake of the thread on its way (a re-send): planned once it has landed. Marked decided below, a stall
        // planned now would be dropped (evaluate sends no extra item for a thread in flight) and never sent.
        if (ctx.inFlight.has(threadId)) continue;

        // Stall conditions found for this run: plan the wake.
        const { stalledProcess } = result;
        const completedAt = Date.parse(live.latestRunCompletedAt ?? "");
        const stalledSince = Number.isFinite(completedAt) ? completedAt : now - ctx.worktreeStallMs;
        const key = `${STALLED_STATUS}:${live.latestRunId}`;
        const derived = {
          status: STALLED_STATUS, key,
          at: new Date(stalledSince + ctx.worktreeStallMs).toISOString(),
          idleSince: new Date(stalledSince).toISOString(),
        };

        if (!ctx.isConfigured(config, bot)) {
          ctx.logNoConfig(bot, threadId, STALLED_STATUS);
          ctx.delivery.record(threadId, { bot, key, status: STALLED_STATUS, at: isoNow(), outcome: "no-config" });
          state.worktreeStalls[threadId] = { runId: live.latestRunId, sentAt: isoNow() };
          schedulePersist();
          results.delete(threadId);
          continue;
        }

        const payload = {
          ...buildNotifyPayload({ bot, shellThread: live, derived, nowIso: isoNow(), pendingWork: [] }),
          stalledProcess: {
            pid: stalledProcess.pid,
            cmd: stalledProcess.cmd.slice(0, 200),
            elapsedMin: Math.max(1, Math.round(stalledProcess.elapsedSec / 60)),
          },
          worktreeDirty: true,
        };

        // Mark as decided now so a restart doesn't re-plan (delivery persists with persistNow).
        state.worktreeStalls[threadId] = { runId: live.latestRunId, sentAt: isoNow() };
        schedulePersist();
        results.delete(threadId);
        out.push({ bot, threadId, key, runId: live.latestRunId, payload, worktreeStall: true, stalledProcess });
        continue;
      }

      // Schedule the check for worktreeStallMs after the run completed.
      const completedAt = Date.parse(live.latestRunCompletedAt ?? "");
      if (!Number.isFinite(completedAt)) continue;
      const dueMs = completedAt + ctx.worktreeStallMs;

      if (dueMs > now) {
        ctx.scheduleAt(timers, threadId, dueMs);
        continue;
      }

      // Due: start the async check if not already running and a slot is free (one that ends evaluates again).
      if (!scanning.has(threadId) && scanning.size < WORKTREE_CHECK_CONCURRENCY) startCheck(threadId, live);
    }

    return out;
  }

  /**
   * A planned stall the pass didn't send (another wake of the thread went first): not decided after all, so the next
   * pass plans it again (its decision was kept when it was planned, to keep a restart from sending it twice).
   */
  function putBack(item) {
    if (!item?.worktreeStall || !item.stalledProcess) return;
    if (state.worktreeStalls[item.threadId]?.runId === item.runId && state.worktreeStalls[item.threadId].sentAt) {
      delete state.worktreeStalls[item.threadId];
      schedulePersist();
    }
    results.set(item.threadId, { runId: item.runId, stalledProcess: item.stalledProcess });
  }

  /** Drop cached state for threads that are gone (see pruneThreadCaches in evaluate.js). */
  function prune(gone) {
    for (const [id] of [...timers]) if (gone(id)) timers.delete(id);
    for (const [id] of [...results]) if (gone(id)) results.delete(id);
    // `scanning` is left alone: a check still running holds its slot (WORKTREE_CHECK_CONCURRENCY) until it ends, and
    // drops it itself then.
  }

  return { on, forgetUnsent, maintainWorktreeStalls, putBack, prune };
}

/** Read worktree stall window from env/config; falls back to DEFAULT_WORKTREE_STALL_MS. */
export function resolveWorktreeStallMs({ env = {}, config } = {}) {
  const raw = env.GROKBOT_DISPATCHER_WORKTREE_STALL_MINUTES ?? config?.worktreeStallMinutes;
  const n = Number(raw);
  if (Number.isFinite(n) && n > 0) return Math.min(Math.max(1, n), 24 * 60) * 60_000;
  return DEFAULT_WORKTREE_STALL_MS;
}
