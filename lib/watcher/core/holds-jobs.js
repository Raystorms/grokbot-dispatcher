// Over 400 lines: every wake that waits on the processes a turn left in its worktree (the completed hold, its cap wake,
// a pending-work stall's busy check) shares one process scan, its samples and its timers.
import { buildNotifyPayload } from "../../wake/payload.js";
import { isShellThreadSettled } from "../../shell-thread.js";
import { JOB_RUNNING_STATUS } from "../../wake/statuses.js";
import { cpuRate, findWorktreeJobs, JOB_START_GRACE_MS, jobRecord, summarizeJobs, updateJobSample } from "../../worktree/jobs/index.js";
import { BUSY_CPU_MS_PER_MIN, BUSY_DEFER_MAX_MS, JOB_CAP_FRESH_MS, JOB_RESAMPLE_MS, JOB_SCAN_TTL_MS } from "./constants.js";
import { runOfKey } from "./runs.js";

/** Job records (or two looks shaped as them) show work going on: CPU used at BUSY_CPU_MS_PER_MIN or more between their looks. */
const busyRate = (recs) => (cpuRate(recs).perMin ?? 0) >= BUSY_CPU_MS_PER_MIN;

/**
 * Background jobs (on when `deps.listProcesses` is given): a completed wake waits while processes the turn
 * started still run from the thread's worktree (lib/worktree/jobs/index.js), and goes out with what ran once they
 * exit. Past the cap a `job-running` wake goes out instead, at most once per cap length. Holds are kept in
 * the state file (`jobHolds`), so a restart picks them up.
 * @param {object} ctx the core's shared context
 */
export function createJobHolds(ctx) {
  const { deps, state, log, liveById, nowMs, isoNow, schedulePersist } = ctx;
  const on = typeof deps.listProcesses === "function";
  /** The newest scan that found a table ({ startMs, doneMs, procs }), and the one running ({ startMs, promise }). */
  let procScan = null;
  let procScanFlight = null;
  /**
   * The process table as of a scan that started at or after `notBeforeMs`: the cached one (younger than
   * JOB_SCAN_TTL_MS) or the one running if it qualifies, else a new scan. `fresh` always scans (a re-scan
   * of held jobs wants the table as it is now). A scan that can't tell (null) or fails is not kept.
   * @returns {Promise<{ startMs: number, doneMs: number, procs: object[] | null }>}
   */
  function scanProcesses({ notBeforeMs = -Infinity, fresh = false } = {}) {
    const usable = (s) => s && !fresh && s.startMs >= notBeforeMs && nowMs() - s.startMs < JOB_SCAN_TTL_MS;
    if (usable(procScan)) return Promise.resolve(procScan);
    if (usable(procScanFlight)) return procScanFlight.promise;
    const startMs = nowMs();
    const flight = { startMs, promise: null };
    flight.promise = Promise.resolve()
      .then(() => deps.listProcesses())
      .then((procs) => {
        const scan = { startMs, doneMs: nowMs(), procs: procs ?? null };
        if (procs && (!procScan || procScan.startMs <= startMs)) procScan = scan;
        return scan;
      })
      .finally(() => {
        if (procScanFlight === flight) procScanFlight = null;
      });
    procScanFlight = flight;
    return flight.promise;
  }
  /** threadIds whose job scan is running */
  const jobScans = new Set();
  /** threadId -> completion key whose scan found no job */
  const jobClear = new Map();
  /** threadId -> { since, stop } exit watcher of the thread's hold */
  const jobWatchers = new Map();
  /** threadId -> time a hold's next look is scheduled for */
  const jobTimers = new Map();
  let jobSampling = false;

  const jobHoldActive = (threadId, runId) => {
    const jh = state.jobHolds[threadId];
    return Boolean(jh) && !jh.releasedAt && (runId === undefined || jh.runId === runId);
  };

  /** threadId -> { atMs, cpu: Map<pid:created, cpuMs> } the last look at its worktree's processes before a pending-work stall */
  const stallSamples = new Map();
  /** threadId -> when a pending-work stall's second look is due */
  const stallTimers = new Map();
  /** threadId -> { runId, atMs, lastMs }: the busy spell a pending-work stall waits for (from, last seen), for BUSY_DEFER_MAX_MS */
  const stallBusySince = new Map();

  /** threadId|key -> whether an earlier run's completion (seen once the thread moved on) left jobs running */
  const earlierRunJobs = new Map();

  const excludePids = () => {
    try {
      return deps.excludePids?.() ?? [];
    } catch {
      return [];
    }
  };

  /**
   * An earlier run's completion delivered after the thread moved on to a newer run (a queued follow-up):
   * if it left jobs running, it is not sent ("drop"), as the newer run's end is the wake and is held
   * for the same jobs. "wait" while the scan runs, "send" otherwise.
   */
  function earlierRunJobCheck(item, current) {
    if (!on || item.final || item.payload.status !== "completed" || !current?.worktreePath) return "send";
    if (item.key === `completed:${current.latestRunId}`) return "send";
    // The later run ended without starting: no later end will come to hold instead of this one.
    if (item.covers) return "send";
    const k = `${item.threadId}|${item.key}`;
    const found = earlierRunJobs.get(k);
    if (found !== undefined) return found ? "drop" : "send";
    if (jobScans.has(k)) return "wait";
    jobScans.add(k);
    const ended = Date.parse(item.payload.at ?? "");
    const beforeMs = (Number.isFinite(ended) ? Math.min(ended, nowMs()) : nowMs()) + JOB_START_GRACE_MS;
    const exclude = excludePids();
    const runId = runOfKey(item.key);
    Promise.resolve()
      .then(async () => {
        // That run's start (not the latest run's): a detached job is found by its directory only if it
        // started during the run.
        let runStartedMs;
        if (typeof deps.fetchProjection === "function") {
          try {
            const run = ((await deps.fetchProjection(item.threadId))?.runs ?? []).find((r) => r?.id === runId);
            runStartedMs = Date.parse(run?.startedAt ?? "");
          } catch {
            runStartedMs = undefined;
          }
        }
        // Seen by a scan that started after the window a job could start in (a shared one qualifies).
        const { procs } = await scanProcesses({ notBeforeMs: beforeMs });
        const jobs = procs ? findWorktreeJobs(procs, { worktreePath: current.worktreePath, beforeMs, runStartedMs, excludePids: exclude }) : [];
        earlierRunJobs.set(k, jobs.length > 0);
      })
      .catch((e) => {
        log("job-scan-failed", { bot: item.bot, threadId: item.threadId, error: e?.message ?? String(e) });
        earlierRunJobs.set(k, false);
      })
      .finally(() => {
        jobScans.delete(k);
        ctx.evaluate();
      });
    return "wait";
  }

  /**
   * A pending-work stall (lib/wake/derive.js) is due for the thread: whether it waits, because processes in its worktree still do
   * something. Two looks at the process table JOB_RESAMPLE_MS apart: CPU used at BUSY_CPU_MS_PER_MIN or more in between
   * (a process new since the first counting all it used, busyRate) is the work going on (its output still changing), so the stall's window starts over
   * (ctx.tasks.noteActivity) and it waits; none, none doing that much (an idle dev server), or the work busy for
   * BUSY_DEFER_MAX_MS already (spinning: hung too), and it goes out. True (waits) while the second look is still to come. Off
   * (no process table, no worktree) or the table unreadable: false.
   * @returns {Promise<boolean>}
   */
  function stallWaits(bot, threadId, live) {
    if (!on || !live?.worktreePath) return Promise.resolve(false);
    const runId = live.latestRunId ?? null;
    // A first look counts only for this run, and only for a few minutes.
    const prev = stallSamples.get(threadId);
    const fresh = prev && prev.runId === runId && nowMs() - prev.atMs < 5 * JOB_RESAMPLE_MS;
    if (fresh && nowMs() - prev.atMs < JOB_RESAMPLE_MS) {
      ctx.scheduleAt(stallTimers, threadId, prev.atMs + JOB_RESAMPLE_MS);
      return Promise.resolve(true);
    }
    return scanProcesses({ notBeforeMs: fresh ? prev.atMs + JOB_RESAMPLE_MS : -Infinity })
      .then(({ procs, startMs }) => {
        const jobs = procs ? findWorktreeJobs(procs, { worktreePath: live.worktreePath, beforeMs: startMs, excludePids: excludePids() }) : [];
        if (!jobs.length) {
          stallSamples.delete(threadId);
          return false;
        }
        const cpu = new Map(jobs.map((p) => [`${p.pid}:${p.createdMs}`, p.cpuMs]));
        stallSamples.set(threadId, { runId, atMs: startMs, cpu });
        if (!fresh) {
          ctx.scheduleAt(stallTimers, threadId, startMs + JOB_RESAMPLE_MS);
          return true;
        }
        // The two looks as job records (cpuRate, the rule a job hold uses too). A process new since the first counts all the
        // CPU it used (it started between them); one that used next to none (a dev server's short child) doesn't make it busy.
        const sampledAt = new Date(startMs).toISOString();
        const prevSampledAt = new Date(prev.atMs).toISOString();
        const recs = [...cpu].map(([k, cpuMs]) => ({ cpuMs, prevCpuMs: prev.cpu.get(k) ?? 0, sampledAt, prevSampledAt }));
        const busy = busyRate(recs);
        // One busy spell: this run's, last seen busy no longer ago than a stall window and a few looks.
        const spell = stallBusySince.get(threadId);
        const since = spell?.runId === runId && nowMs() - spell.lastMs <= ctx.stallMs + 5 * JOB_RESAMPLE_MS ? spell : null;
        if (!busy || (since && nowMs() - since.atMs >= BUSY_DEFER_MAX_MS)) {
          // Goes out: the next stall (another run, or this one after a new busy spell) starts from nothing.
          stallSamples.delete(threadId);
          stallBusySince.delete(threadId);
          return false;
        }
        stallBusySince.set(threadId, { runId, atMs: since?.atMs ?? nowMs(), lastMs: nowMs() });
        stallSamples.delete(threadId);
        ctx.tasks.noteActivity(threadId);
        // Its window starts over now: looked at again when it ends (the poll is the fallback).
        ctx.scheduleAt(stallTimers, threadId, nowMs() + ctx.stallMs);
        log("hold-stall-busy", { bot, threadId, runId, processes: jobs.length });
        return true;
      })
      .catch((e) => {
        log("job-scan-failed", { bot, threadId, error: e?.message ?? String(e) });
        stallSamples.delete(threadId);
        return false;
      });
  }
  /**
   * The completed wake waits for background jobs: true while a scan for them runs or they run. Only
   * the latest run's `completed` in a worktree, never a final wake.
   */
  function heldForJobs(item, current) {
    if (!on || item.final || item.payload.status !== "completed" || !current?.worktreePath) return false;
    if (current.status !== "completed" || item.key !== `completed:${current.latestRunId}`) return false;
    const jh = state.jobHolds[item.threadId];
    if (jh?.key === item.key) return !jh.releasedAt;
    if (jobClear.get(item.threadId) === item.key) return false;
    startJobScan(item.bot, item.threadId, item.key, current);
    return true;
  }

  function startJobScan(bot, threadId, key, live) {
    if (jobScans.has(threadId)) return;
    jobScans.add(threadId);
    const done = Date.parse(live.latestRunCompletedAt ?? "");
    const beforeMs = (Number.isFinite(done) ? Math.min(done, nowMs()) : nowMs()) + JOB_START_GRACE_MS;
    const runStartedMs = Date.parse(live.latestRunStartedAt ?? "");
    const exclude = excludePids();
    const requestedMs = nowMs();
    Promise.resolve()
      .then(() => scanProcesses({ notBeforeMs: beforeMs }))
      .then(({ procs, startMs: scanStart }) => {
        const jobs = procs ? findWorktreeJobs(procs, { worktreePath: live.worktreePath, beforeMs, runStartedMs, excludePids: exclude }) : [];
        const cur = liveById.get(threadId);
        // Moved on while it scanned: the planner won't ask for this completion again.
        if (!cur || cur.status !== "completed" || `completed:${cur.latestRunId}` !== key) return;
        if (!jobs.length) {
          jobClear.set(threadId, key);
          return;
        }
        // The sample is as of when its scan started (a shared one may be older than the hold): what happened
        // after is not in it. The hold itself starts when it was asked for.
        const at = new Date(scanStart).toISOString();
        const runId = key.slice("completed:".length);
        state.jobHolds[threadId] = { bot, key, runId, endedAt: cur.latestRunCompletedAt ?? null, since: new Date(Math.max(scanStart, requestedMs)).toISOString(), sampledAt: at, capWakes: 0, procs: jobs.map((p) => ({ ...jobRecord(p), sampledAt: at })) };
        schedulePersist();
        const roots = jobs.filter((p) => p.pid === p.rootPid);
        log("hold-background-jobs", { bot, threadId, runId, jobs: roots.length, processes: jobs.length, pids: roots.slice(0, 10).map((p) => p.pid), capMin: Math.round(ctx.jobHoldMs / 60_000) });
      })
      .catch((e) => {
        // Can't tell: send it (a wake too early beats none).
        log("job-scan-failed", { bot, threadId, error: e?.message ?? String(e) });
        jobClear.set(threadId, key);
      })
      .finally(() => {
        jobScans.delete(threadId);
        ctx.evaluate();
      });
  }

  function dropJobHold(threadId) {
    jobWatchers.get(threadId)?.stop?.();
    jobWatchers.delete(threadId);
    jobTimers.delete(threadId);
    delete state.jobHolds[threadId];
  }

  function releaseJobHold(threadId, jh, reason) {
    jh.releasedAt = isoNow();
    jobWatchers.get(threadId)?.stop?.();
    jobWatchers.delete(threadId);
    jobTimers.delete(threadId);
    const roots = jh.procs.filter((p) => p.pid === p.rootPid);
    log("release-background-jobs", {
      bot: jh.bot,
      threadId,
      runId: jh.runId,
      reason,
      heldSec: Math.round((Date.parse(jh.releasedAt) - Date.parse(jh.since)) / 1000),
      exitCodes: roots.slice(0, 10).map((p) => (Number.isInteger(p.exitCode) ? p.exitCode : null)),
    });
  }

  /** One exit watcher per hold; the periodic re-scan covers what it can't watch. */
  function ensureExitWatch(threadId, jh) {
    if (typeof deps.watchJobExits !== "function" || jobWatchers.get(threadId)?.since === jh.since) return;
    let w = null;
    try {
      w = deps.watchJobExits(
        jh.procs.filter((p) => !p.endedAt),
        (event) => onJobExit(threadId, jh.since, event),
      );
    } catch (e) {
      log("job-watch-failed", { threadId, error: e?.message ?? String(e) });
    }
    jobWatchers.set(threadId, { since: jh.since, stop: () => w?.stop?.() });
  }

  function onJobExit(threadId, since, event) {
    const jh = state.jobHolds[threadId];
    if (!jh || jh.since !== since || jh.releasedAt || event?.unwatched || event?.watching) return;
    const rec = jh.procs.find((p) => p.pid === event?.pid && !p.endedAt);
    if (!rec) return;
    const ended = typeof event.endedAt === "string" && Number.isFinite(Date.parse(event.endedAt)) ? event.endedAt : isoNow();
    rec.endedAt = new Date(Math.min(Date.parse(ended), nowMs())).toISOString();
    if (Number.isInteger(event.exitCode)) rec.exitCode = event.exitCode;
    schedulePersist();
    ctx.evaluate();
  }

  function resampleJobs() {
    if (jobSampling) return;
    jobSampling = true;
    // A sample is as of when its scan started: a process started (or ended) while it ran may be missing.
    const requestedIso = new Date(nowMs()).toISOString();
    Promise.resolve()
      .then(() => scanProcesses({ fresh: true }))
      .then(({ procs, startMs: scanStart }) => {
        const startIso = new Date(scanStart).toISOString();
        // When the look was finished: a slow scan (or one that timed out) still counts as fresh for a cap wake.
        const doneIso = isoNow();
        for (const jh of Object.values(state.jobHolds)) {
          if (jh.releasedAt) continue;
          jh.checkedAt = doneIso;
          if (!procs) continue;
          updateJobSample(jh.procs, procs, scanStart);
          jh.sampledAt = startIso;
        }
      })
      .catch((e) => {
        log("job-scan-failed", { error: e?.message ?? String(e) });
        const doneIso = isoNow();
        for (const jh of Object.values(state.jobHolds)) {
          if (jh.releasedAt) continue;
          // Looked at again after the re-scan interval, not at once; a due cap wake goes out on what is known.
          jh.checkedAt = doneIso;
          // Every process was seen to exit and the table can't be read: let it go rather than hold on nothing.
          if (!jh.procs.some((p) => !p.endedAt)) jh.sampledAt = requestedIso;
        }
      })
      .finally(() => {
        schedulePersist();
        jobSampling = false;
        ctx.evaluate();
      });
  }

  /**
   * Holds for background jobs: drop the ones whose thread moved on (a new turn, settled, deleted; a settled one's
   * completion goes out as its final wake, finals.js), release the ones whose jobs all ended (the planner then sends
   * the completed wake, with them), re-scan the rest now and then, and plan a `job-running` wake once per cap length.
   */
  function maintainJobHolds(tracked, config) {
    const out = [];
    const botOf = new Map(tracked.map((t) => [t.threadId, t.bot]));
    const jobHoldMs = ctx.jobHoldMs;
    let dirty = false;
    let resample = false;
    for (const [threadId, jh] of Object.entries(state.jobHolds)) {
      const live = liveById.get(threadId);
      if (!live) {
        if (!botOf.has(threadId)) {
          dropJobHold(threadId);
          dirty = true;
        }
        continue;
      }
      const movedOn = Boolean(live.deletedAt) || isShellThreadSettled(live) || live.latestRunId !== jh.runId || live.status !== "completed";
      if (jh.releasedAt) {
        if (movedOn || state.threads[threadId]?.key === jh.key) {
          dropJobHold(threadId);
          dirty = true;
        }
        continue;
      }
      if (movedOn) {
        log("release-background-jobs", { bot: jh.bot, threadId, runId: jh.runId, reason: "moved-on", status: live.status ?? null });
        // A new turn started while held: the held completion never goes out, and that turn's wake lists it
        // (at the held run's end; `live` already shows the new run), its final wake too when the thread settled.
        if (!live.deletedAt && live.latestRunId !== jh.runId) ctx.folds.add(threadId, { key: jh.key, status: "completed", at: jh.endedAt ?? null });
        dropJobHold(threadId);
        dirty = true;
        continue;
      }
      if (!jh.procs.some((p) => !p.endedAt)) {
        // Only once a scan after the last exit found nothing new: a step that exits may have started a
        // worker that carries on (it joins the job on that scan).
        const lastEnd = Math.max(...jh.procs.map((p) => Date.parse(p.endedAt ?? "")).filter(Number.isFinite));
        if (!(Date.parse(jh.sampledAt ?? jh.since) >= lastEnd)) {
          resample = true;
          continue;
        }
        releaseJobHold(threadId, jh, "exited");
        dirty = true;
        continue;
      }
      ensureExitWatch(threadId, jh);
      // Recorded already (e.g. a state file from before the count was kept): counted, never planned again.
      const recorded = state.threads[threadId];
      if (recorded?.key === `${JOB_RUNNING_STATUS}:${jh.runId}#${(jh.capWakes ?? 0) + 1}`) {
        jh.capWakes = (jh.capWakes ?? 0) + 1;
        jh.lastCapAt = recorded.at ?? isoNow();
        dirty = true;
      }
      const n = (jh.capWakes ?? 0) + 1;
      const now = nowMs();
      const lastCap = Date.parse(jh.lastCapAt ?? "");
      // Never more than one per cap length, also when a restart finds several due.
      const capDue = Math.max(Date.parse(jh.since) + jobHoldMs * n, Number.isFinite(lastCap) ? lastCap + jobHoldMs : -Infinity);
      const looked = Date.parse(jh.checkedAt ?? jh.sampledAt ?? jh.since);
      if (!(now >= capDue)) {
        if (!(now < looked + JOB_RESAMPLE_MS)) resample = true;
        ctx.scheduleAt(jobTimers, threadId, Math.min(capDue, looked + JOB_RESAMPLE_MS));
        continue;
      }
      // Due: from a fresh look, so the wake can say whether the job still does anything.
      if (!(now - looked <= JOB_CAP_FRESH_MS)) {
        resample = true;
        continue;
      }
      const bot = botOf.get(threadId) ?? jh.bot;
      // Still doing something (CPU used between the last two looks, BUSY_CPU_MS_PER_MIN or more): nothing for the bot to
      // act on yet. Looked at again every JOB_RESAMPLE_MS; the wake goes out once the jobs sit idle (likely hung), once they
      // have been busy BUSY_DEFER_MAX_MS past the cap (spinning: hung too), or, as `completed`, once they end.
      if (busyRate(jh.procs) && now < capDue + BUSY_DEFER_MAX_MS) {
        if (jh.busyLogged !== n) {
          jh.busyLogged = n;
          dirty = true;
          log("job-running-busy", { bot, threadId, runId: jh.runId, capWake: n });
        }
        ctx.scheduleAt(jobTimers, threadId, looked + JOB_RESAMPLE_MS);
        if (!(now < looked + JOB_RESAMPLE_MS)) resample = true;
        continue;
      }
      const summary = summarizeJobs(jh.procs, now);
      const key = `${JOB_RUNNING_STATUS}:${jh.runId}#${n}`;
      if (!ctx.isConfigured(config, bot)) {
        ctx.logNoConfig(bot, threadId, JOB_RUNNING_STATUS);
        ctx.delivery.record(threadId, { bot, key, status: JOB_RUNNING_STATUS, at: isoNow(), outcome: "no-config" });
        continue;
      }
      const payload = {
        ...buildNotifyPayload({ bot, shellThread: live, derived: { status: JOB_RUNNING_STATUS, key, at: new Date(capDue).toISOString() }, nowIso: isoNow() }),
        jobHoldMin: Math.round(jobHoldMs / 60_000),
        jobsHeldSec: Math.max(0, Math.round((now - Date.parse(jh.since)) / 1000)),
        capWake: n,
        ...summary,
      };
      out.push({ bot, threadId, key, runId: jh.runId, payload });
    }
    if (dirty) schedulePersist();
    if (resample) resampleJobs();
    return out;
  }

  /** The completed wake's jobs block, once its hold is released. */
  function withJobs(item) {
    const jh = state.jobHolds[item.threadId];
    if (item.payload.status !== "completed" || jh?.key !== item.key || !jh.releasedAt) return item.payload;
    const until = Date.parse(jh.releasedAt);
    return { ...item.payload, jobsHeldSec: Math.max(0, Math.round((until - Date.parse(jh.since)) / 1000)), ...summarizeJobs(jh.procs, until) };
  }

  /** Drop what is kept for threads that are gone (see pruneThreadCaches). */
  function prune(gone, idOf) {
    for (const map of [jobClear, stallSamples, stallTimers, stallBusySince]) for (const id of [...map.keys()]) if (gone(id)) map.delete(id);
    for (const key of [...earlierRunJobs.keys()]) if (gone(idOf(key))) earlierRunJobs.delete(key);
  }

  return { on, jobHoldActive, heldForJobs, earlierRunJobCheck, stallWaits, maintainJobHolds, withJobs, prune };
}
