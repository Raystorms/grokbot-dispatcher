import { findBotConfig } from "../../notify-config.js";
import { deriveNotifyState, holdingWork, isHeldForPendingWork, planNotifications, resolveMonitorHoldMs, resolveStallMs } from "./planning.js";
import { HELD_STATES } from "../../takeover.js";
import { createPauseController } from "../../usage/pause/controller.js";
import { resolveJobHoldMs } from "../../worktree/jobs/index.js";
import { MAX_TIMER_MS, PERSIST_COALESCE_MS } from "./constants.js";
import { createDelivery } from "./delivery.js";
import { createFinals } from "./finals.js";
import { createFolds } from "./folds.js";
import { createJobHolds } from "./holds-jobs.js";
import { createTaskHolds } from "./holds-tasks.js";
import { createLimitArms } from "./limit-arms.js";
import { createResends } from "./resends.js";
import { runOfKey } from "./runs.js";
import { createSettle } from "./settle.js";
import { createSnapshot } from "./snapshot.js";
import { createStepIn } from "./step-in.js";
import { resolveWakePolicy } from "../../wake/policy.js";

export {
  BOT_WAIT_RECHECK_MS,
  HIDDEN_RUN_RECHECK_MS,
  JOB_RESAMPLE_MS,
  JOB_SCAN_TTL_MS,
  MAX_DELIVERY_ROUNDS,
  MAX_RESENDS,
  PERSIST_COALESCE_MS,
  RESEND_EVERY_MS,
  RESEND_FIRST_MS,
  RESULT_PROJECTION_TTL_MS,
  STEPPED_IN_BACKOFF_MS,
  USER_RECHECK_MS,
} from "./constants.js";

/**
 * Watcher decision core, free of sockets and timers so it can be tested.
 *
 * - The HTTP shell snapshot is authoritative: it replaces the view (active + archived threads),
 *   except threads the stream has already moved past its `snapshotSequence` (a slow poll must
 *   not roll a thread back to a state that was already notified).
 * - Stream snapshots only upsert. subscribeShell sends a second, empty `snapshot` right after
 *   the full one; clearing on it emptied the view and made the first-run baseline record nothing.
 * - Nothing is planned before the first HTTP snapshot.
 * - A `thread.updated` that reaches a new notifiable state is evaluated at once, so a state the
 *   thread shows only briefly is still seen; a run end it has moved past by the POST is dropped (below).
 * - Each bot's wake policy (lib/wake/policy.js, `wake` in notify.json): under `act` (the default) a run end
 *   goes out only once the thread has stayed in it for `settleSeconds` (settle.js), and a run end behind a
 *   newer run that has started is not sent; either is folded into the next wake (`foldedEnds`, folds.js).
 * - One delivery per thread at a time, so an older state cannot land after a newer one. A state
 *   reached meanwhile is queued and sent next, unless the thread has moved past it by then.
 * - A busy thread is never woken: a run end is sent only while it is the thread's state. A latest run
 *   that ended while an earlier one still runs (a follow-up queued and cancelled before it started) is no
 *   state of its own, an unstarted cancel is recorded, not sent, when the turn before it is accounted for,
 *   and a run end the thread moved past before its POST is dropped (`skip-moved-on`).
 * - A run whose end the shell never showed (a queued follow-up became the latest run first) is
 *   looked up in the thread projection and its end state sent before anything newer.
 * - A bot waiting on the thread with `--wait` gets nothing until its wait ends; a state it then
 *   saw in the wait's result is recorded, not sent (see lib/sent-log.js).
 * - A wake the bot has not `read` since is re-sent (`resend: n`) after RESEND_FIRST_MS, then every
 *   RESEND_EVERY_MS, at most MAX_RESENDS times, while the thread is still in that state, unsettled
 *   and not paused, and nobody wrote in it since. Which wakes, the bot's `resend` mode says: by default
 *   (`input-only`) only questions and approvals.
 * - A completion held for pending work (the backend's `events.pendingWork`: a delegated task, or a background
 *   command or watch the agent waits on) goes out as `stalled` once the thread has shown no activity (run end,
 *   or a change in its pending work) for the stall window; watches alone hold it for the monitor cap, then it
 *   goes out as usual. Derived from timestamps, so a restart catches up on it like any other state.
 * - A completed, stalled, job-running or error wake carries a `result` block (lib/wake/result.js),
 *   built just before the POST from the thread projection and `headCommit`; a wake never waits on it
 *   failing.
 * - Background jobs (on when `listProcesses` is given): a completed wake waits while processes the
 *   turn started still run from the thread's worktree (lib/worktree/jobs/index.js), and goes out with what
 *   ran once they exit. Past the cap (GROKBOT_DISPATCHER_JOB_HOLD_MINUTES) a `job-running` wake goes out instead,
 *   at most once per cap length. Kept in the state file (`jobHolds`), so a restart picks it up.
 * - Any finished, unsettled thread that got no wake for its turn gets a `stalled` one (`unwoken`)
 *   after the stall window, whatever held it: a hold nobody thought of costs one late wake.
 * - At most one wake per (thread, run, status) goes out per watcher run (see wakeId in planning.js):
 *   a state that comes back after another was recorded over it is recorded as `duplicate` and logged
 *   (`duplicate-wake-blocked`), not sent. Only a re-send or a `final` wake may repeat one.
 * - A thread settled while its last turn ran across a watcher restart (or ended while no watcher
 *   ran) gets one `final` wake for that turn's end, settled or not. `lastSeenAt` in the state file
 *   (and the previous watcher's pid record) says when the previous watcher last heard from T3.
 *
 * @param {object} deps
 * @param {{ createdAt?: string, threads: Record<string, object> }} deps.state persisted notify state (mutated)
 * @param {boolean} deps.baseline state file is new: record current states without sending
 * @param {() => void} deps.persist write the state file now; the core coalesces its calls (flushPersist writes what is pending)
 * @param {number} [deps.persistCoalesceMs] how long changes are gathered into one write (PERSIST_COALESCE_MS)
 * @param {() => boolean} [deps.ownsState] false once another watcher owns the state file: a gathered write is dropped
 * @param {() => { bot: string, threadId: string }[]} deps.readTracked
 * @param {() => object} deps.readConfig
 * @param {(entry: object, payload: object) => Promise<object>} deps.post deliver one payload to the bot's
 *   entry (the process passes deliverWake, lib/notify-send.js); `{ ok, status?, attempts, permanent?, error? }`
 * @param {(event: string, fields?: object) => void} deps.log
 * @param {() => boolean} [deps.canSend] false when another watcher owns the pid file
 * @param {boolean} [deps.dryRun] log would-be notifies for every tracked bot, never POST
 *
 * Takeover detection (on when `fetchProjection` is given): a new user message in a bot's thread
 * that no bot sent and that answers nothing pending means the user stepped in. The bot is woken
 * once (`user-stepped-in`) and its notifications for that thread are held (states recorded, not
 * sent) until it hands the thread back. See lib/takeover.js.
 * @param {(threadId: string) => Promise<object>} [deps.fetchProjection]
 * @param {(threadId: string) => { messages: Map<string, string>, waiting?: Set<string>, seen?: Map<string, Set<string>> }} [deps.readSent]
 *   every bot's sent log for the thread; `waiting`/`seen` are keyed by lower-case bot name
 * @param {(bot: string, threadId: string) => string | null} [deps.lastReadAt] when the bot last ran `read` on the thread
 * @param {() => { threads: Record<string, object> }} [deps.readTakeovers]
 * @param {(threadId: string, fn: (prev: object | null) => object | null) => void} [deps.updateTakeover]
 * @param {(bot: string) => boolean} [deps.hasSentLog] false: the bot's grokbot-dispatcher records nothing it sends
 * @param {(ms: number, fn: () => void) => void} [deps.later] schedule a re-check (the process passes setTimeout)
 * @param {() => number} [deps.now]
 * @param {number} [deps.stallMs] fixed stall window; otherwise resolveStallMs(deps.env, notify config)
 * @param {Record<string, string | undefined>} [deps.env] for GROKBOT_DISPATCHER_STALL_MINUTES and GROKBOT_DISPATCHER_MONITOR_HOLD_MINUTES
 * @param {number} [deps.monitorHoldMs] fixed monitor cap; otherwise resolveMonitorHoldMs(deps.env, notify config)
 * @param {(thread: object) => object[]} [deps.pendingWork] the work a thread has handed off and still waits on (the
 *   worker's `events.pendingWork`); left out, nothing is ever held for pending work
 * @param {{ wakePolicy?: string, settleSeconds?: number, resend?: string }} [deps.wakeDefaults] the wake policy of
 *   a bot that has none in notify.json (else `act`; see resolveWakePolicy)
 * @param {(threadId: string) => Promise<object>} [deps.fetchResultProjection] projection for a wake's
 *   result block (defaults to fetchProjection)
 * @param {(where: { worktreePath?: string, branch?: string }) => Promise<string | null>} [deps.headCommit]
 * @param {() => Promise<object[] | null>} [deps.listProcesses] process table for background jobs (null: can't tell)
 * @param {(recs: object[], onEvent: (e: object) => void) => ({ stop: () => void } | null)} [deps.watchJobExits]
 * @param {() => number[]} [deps.excludePids] the watcher's own pids (never a job)
 * @param {number} [deps.jobHoldMs] fixed job-hold cap; otherwise resolveJobHoldMs(deps.env, notify config)
 * @param {string | null} [deps.previousSeenAt] when the previous watcher last heard from T3 (its pid record)
 * @param {(instanceId: string | null) => Promise<object>} [deps.usageForWake] the `usage` block each POST
 *   carries (createUsageReader().forWake); without it payloads are sent as built
 *
 * Low-usage pause (on with usageForWake, fetchProjection, dispatchCommand and recordSent; see
 * lib/usage/pause/controller.js): a thread with a `pauseAt` threshold (its launch record, or the bot's default) is
 * asked to wrap up once its account's usage left drops below it, compacted when the turn ends, woken as
 * `paused-low-usage` and resumed at the reset time.
 * @param {(command: object) => Promise<object>} [deps.dispatchCommand] an orchestration command to T3
 * @param {(bot: string, threadId: string, messageId: string) => void} [deps.recordSent] record a message
 *   the watcher sends for a bot (its sent log), so it is never taken for the user stepping in
 *
 * Limit auto-resume (on with armLimitResume; the default for every tracked thread): a thread whose
 * latest run stopped on the account's usage limit is armed to resume at the reset (t3: T3's own limit
 * recovery), once per run, before its `limit` wake goes out, which then says `autoResume: true` and
 * `resumeAt`. Not armed: a thread opted out with `auto-resume --off` (every later limit stop included),
 * one T3 already shows a recovery for that run (armed by T3's settings, or turned off by the user), no
 * reset time, a question or approval waiting, the user stepped in, or a low-usage pause on it.
 * @param {(threadId: string, opts?: { off?: boolean }) => Promise<object>} [deps.armLimitResume] arm (or
 *   with `off`, disarm) the backend's resume of a limit-stopped thread (the worker's limits.autoResume)
 * @param {() => (Record<string, { off?: boolean }> | null)} [deps.readAutoResumeOptOuts] opted-out
 *   threads (lib/limit-resume.js); null when unreadable, which arms nothing
 *
 * The parts live next to this file, each built from one shared context (`ctx`) and reached through it,
 * so a part calls another's functions at call time: snapshot.js (the view of T3's threads, hidden runs),
 * delivery.js (sending and recording; resends.js re-sends, wake-blocks.js the blocks a wake carries), settle.js
 * (the settle window), folds.js (`foldedEnds`), holds-tasks.js,
 * holds-jobs.js, limit-arms.js, finals.js (final and unwoken wakes) and step-in.js (takeover). This file
 * keeps the state-file writes, the per-pass evaluate and the per-thread cache pruning.
 */
export function createWatcherCore(deps) {
  const { state, readTracked, readConfig, log } = deps;
  // The state file is written once per burst of changes (a pass, a stream chunk), not once per change.
  // The watcher flushes what is pending before each pid-record write and on exit (`watch --stop` and a
  // replacing start included: they ask it to exit, see exitWhenStopped), so the file is never behind what
  // the pid record says was seen. It is not flushed after a crash, once a successor owns the file, or when
  // a watcher that doesn't answer a stop is killed on Windows: the file is then as it was a moment earlier. Written at once (persistNow) where the file must not lag what went out: a recorded wake (a
  // restart must not send it again), a change kept before it is sent, a handback (takeover.json has it).
  let persistTimer = null;
  function persistNow() {
    clearTimeout(persistTimer);
    persistTimer = null;
    deps.persist();
  }
  /** The gathered write: dropped once another watcher owns the state file (written over it, it would undo its records). */
  function writePending() {
    clearTimeout(persistTimer);
    persistTimer = null;
    if (!deps.ownsState || deps.ownsState()) deps.persist();
    else log("state-write-skipped-not-owner");
  }
  function schedulePersist() {
    if (persistTimer) return;
    persistTimer = setTimeout(writePending, deps.persistCoalesceMs ?? PERSIST_COALESCE_MS);
    // A pending write never keeps the process up: the watcher flushes it on exit.
    persistTimer.unref?.();
  }
  /** Write what is pending now (before a pid-record write, on exit); nothing when nothing is. */
  function flushPersist() {
    if (persistTimer) writePending();
  }
  const canSend = deps.canSend ?? (() => true);
  const dryRun = Boolean(deps.dryRun);
  const nowMs = () => (deps.now ? deps.now() : Date.now());
  const isoNow = () => new Date(nowMs()).toISOString();
  const stallMsFor = (config) => (Number.isFinite(deps.stallMs) ? deps.stallMs : resolveStallMs({ env: deps.env ?? {}, config }));
  const jobHoldMsFor = (config) => (Number.isFinite(deps.jobHoldMs) ? deps.jobHoldMs : resolveJobHoldMs({ env: deps.env ?? {}, config }));
  const monitorHoldMsFor = (config) => (Number.isFinite(deps.monitorHoldMs) ? deps.monitorHoldMs : resolveMonitorHoldMs({ env: deps.env ?? {}, config }));
  /** Each thread version's pending work, asked of the backend once (a version is never changed, only replaced). */
  const pendingByThread = new WeakMap();
  /** bots whose missing webhook config was logged: one line per bot per watcher run, not one per thread per poll */
  const noConfigLogged = new Set();
  state.userSeen ??= {};
  /** threadId -> { runId, at }: when a hold for pending work was first seen (see noteTaskActivity) */
  state.holdSeen ??= {};

  /** What the parts share. Set on each pass: config, stallMs, jobHoldMs, pauseHeld, armHeld. */
  const ctx = {
    deps,
    state,
    log,
    nowMs,
    isoNow,
    schedulePersist,
    persistNow,
    canSend: () => canSend(),
    dryRun,
    takeoverOn: typeof deps.fetchProjection === "function",
    liveById: new Map(),
    /** threadIds with a delivery or re-send in flight */
    inFlight: new Set(),
    /** threadId -> newest item planned while that thread's delivery was in flight */
    queued: new Map(),
    stats: { trackedThreads: 0, notified: 0 },
    stallMs: stallMsFor(undefined),
    jobHoldMs: jobHoldMsFor(undefined),
    monitorHoldMs: monitorHoldMsFor(undefined),
    /** The notify config read for this pass. */
    config: undefined,
    /** The bot's wake policy (lib/wake/policy.js) as of this pass's config. */
    wakePolicyFor: (bot) => resolveWakePolicy(ctx.config, bot, deps.wakeDefaults),
    /** Threads whose usual wakes wait for their pause wake (set on each pass). */
    pauseHeld: new Set(),
    /** Threads whose limit wake waits for their auto-resume to be armed (set on each pass). */
    armHeld: new Set(),
    evaluate: () => evaluate(),
    /** A wake can go to the bot: a dry run logs every tracked bot's; otherwise its webhook must be configured. */
    isConfigured: (config, bot) => dryRun || Boolean(findBotConfig(config, bot)),
    logNoConfig: (bot, threadId, status) => {
      if (noConfigLogged.has(bot)) return;
      noConfigLogged.add(bot);
      log("skip-no-config", { bot, threadId, status });
    },
    /** The thread's pending work (the backend's `events.pendingWork`). */
    pendingOf(live) {
      if (!live || typeof live !== "object" || typeof deps.pendingWork !== "function") return [];
      let work = pendingByThread.get(live);
      if (!work) {
        try {
          work = deps.pendingWork(live) ?? [];
        } catch (e) {
          log("pending-work-failed", { threadId: live.id ?? null, error: e?.message ?? String(e) });
          work = [];
        }
        pendingByThread.set(live, work);
      }
      return work;
    },
    /** The thread's pending work that holds its wake now (holdingWork with the watcher's clock and task activity). */
    holding: (live) =>
      holdingWork(live, ctx.pendingOf(live), nowMs(), { monitorHoldMs: ctx.monitorHoldMs, activitySinceMs: ctx.tasks.activitySince(live.id), heldSinceMs: ctx.tasks.heldSince(live.id) }),
    /** The thread's wake is held for pending work (see isHeldForPendingWork). */
    isHeld: (live) => Boolean(live) && isHeldForPendingWork(live, ctx.holding(live)),
    /** deriveNotifyState with the watcher's clock, stall window, pending work and task activity. */
    derive: (live) =>
      deriveNotifyState(live, nowMs(), {
        pendingWork: ctx.pendingOf(live),
        stallMs: ctx.stallMs,
        monitorHoldMs: ctx.monitorHoldMs,
        activitySinceMs: ctx.tasks.activitySince(live.id),
        heldSinceMs: ctx.tasks.heldSince(live.id),
      }),
    /** Run a timer-driven look at `dueMs` (one per thread and deadline; the poll is the fallback). */
    scheduleAt(timers, threadId, dueMs) {
      if (!(dueMs > nowMs()) || timers.get(threadId) === dueMs) return;
      timers.set(threadId, dueMs);
      deps.later?.(Math.min(dueMs - nowMs() + 50, MAX_TIMER_MS), () => {
        if (timers.get(threadId) === dueMs) timers.delete(threadId);
        evaluate();
      });
    },
  };
  const { liveById, inFlight, queued, stats } = ctx;
  ctx.pauses = createPauseController({
    state,
    // Its writes go around the commands it sends (ids kept before they go out, results after): at once.
    persist: persistNow,
    log,
    nowMs: () => nowMs(),
    isoNow: () => isoNow(),
    later: deps.later,
    liveById,
    usageFor: typeof deps.usageForWake === "function" ? (threadId) => ctx.delivery.usageFor(threadId) : undefined,
    fetchProjection: deps.fetchProjection,
    dispatchCommand: typeof deps.fetchProjection === "function" ? deps.dispatchCommand : undefined,
    recordSent: deps.recordSent,
    canSend: () => canSend(),
    dryRun: Boolean(deps.dryRun),
    evaluate: () => evaluate(),
    // Read fresh right before each message the pause sends: the user may have stepped in meanwhile.
    heldByUser: (threadId) => ctx.stepIn.heldByUser(threadId),
    heldForWork: (live) => ctx.isHeld(live),
  });
  /** threadId -> completed wake held for background jobs (persisted, see maintainJobHolds) */
  state.jobHolds ??= {};
  ctx.snapshot = createSnapshot(ctx);
  ctx.tasks = createTaskHolds(ctx);
  ctx.jobs = createJobHolds(ctx);
  ctx.limits = createLimitArms(ctx);
  ctx.finals = createFinals(ctx);
  ctx.stepIn = createStepIn(ctx);
  ctx.delivery = createDelivery(ctx);
  ctx.folds = createFolds(ctx);
  ctx.settle = createSettle(ctx);
  const resends = createResends(ctx);
  const { snapshot, tasks, jobs, limits, finals, stepIn, delivery, pauses, folds, settle } = ctx;
  let baselinePending = Boolean(deps.baseline);

  /**
   * Per-thread collections must not outgrow the threads: dropped for a thread that is gone (deleted, or
   * absent from T3 and no longer tracked: one a bot tracks may only be missing from a snapshot for now,
   * and what is kept per thread, e.g. the runs last seen busy, must survive that), and, for what only
   * de-duplicates a log line or caches a read, also once it settled (or was archived with that stall
   * handled). Run at the start of every pass.
   */
  function pruneThreadCaches(tracked) {
    const trackedIds = new Set(tracked.map((t) => t.threadId));
    const gone = (id) => {
      const live = liveById.get(id);
      return live ? Boolean(live.deletedAt) : !trackedIds.has(id);
    };
    const idOf = (key) => key.slice(0, key.indexOf("|"));
    for (const part of [stepIn, snapshot, tasks, jobs, finals, limits, delivery, pauses, folds, settle]) part.prune(gone, idOf);
  }

  /** The watcher's first start, never later than now: a clock set back must not make every new state look old (kept, so it stays put as time moves on). */
  function notBeforeNow() {
    const created = Date.parse(state.createdAt ?? "");
    if (Number.isFinite(created) && created > nowMs()) {
      state.createdAt = isoNow();
      schedulePersist();
    }
    return state.createdAt;
  }

  /** @returns {Promise<void>} settles when the deliveries started by this call finish */
  function evaluate() {
    if (!snapshot.haveSnapshot) return Promise.resolve();
    const tracked = readTracked();
    pruneThreadCaches(tracked);
    stats.trackedThreads = tracked.length;
    const config = readConfig();
    ctx.config = config;
    ctx.stallMs = stallMsFor(config);
    ctx.jobHoldMs = jobHoldMsFor(config);
    ctx.monitorHoldMs = monitorHoldMsFor(config);
    finals.startFinalWatch(tracked);
    const baselinePass = baselinePending;
    const takeovers = ctx.takeoverOn ? stepIn.scanUserMessages(tracked, config) : {};
    // Before the planner: a turn the pause took over holds the thread's usual wake in this pass.
    const paused = baselinePending
      ? { hold: new Set(), items: [] }
      : pauses.plan(tracked, config, takeovers, (id) => HELD_STATES.has(takeovers[id]?.state) || stepIn.checking(id));
    ctx.pauseHeld = paused.hold;
    // Before the planner: a limit stop is armed to resume before its wake goes out, so the wake says so.
    ctx.armHeld = baselinePending ? new Set() : limits.planLimitArms(tracked, takeovers);
    // Before the planner: a run end recorded here unblocks the thread's newer state in this pass.
    const hiddenSends = snapshot.haveSnapshot && !baselinePending ? snapshot.planHiddenEnds(tracked, config, takeovers) : [];
    snapshot.saveHiddenRuns();
    snapshot.saveBusyRuns();
    // A wake waiting out its settle window whose state the thread has left: folded, before anything newer is planned.
    // One whose thread has only queued a follow-up since is sent once due (the planner no longer plans it).
    const settled = baselinePending ? [] : settle.reconcile(tracked);
    const { send: plannedNow, record: recorded } = planNotifications({
      tracked,
      liveById,
      state,
      baseline: baselinePending,
      notBefore: notBeforeNow(),
      nowIso: isoNow(),
      stallMs: ctx.stallMs,
      monitorHoldMs: ctx.monitorHoldMs,
      pendingWork: ctx.pendingOf,
      activitySince: tasks.activitySince,
      heldSince: tasks.heldSince,
      endPending: snapshot.endPending,
      isConfigured: (bot) => ctx.isConfigured(config, bot),
      woken: delivery.wasWoken,
      hold: (threadId) =>
        stepIn.checking(threadId) || snapshot.heldByHiddenEnd(threadId) || ctx.pauseHeld.has(threadId) || ctx.armHeld.has(threadId)
          ? "checking"
          : HELD_STATES.has(takeovers[threadId]?.state)
            ? "paused"
            : null,
    });
    tasks.logHolds(tracked);
    const planned = [...plannedNow, ...settled.filter((item) => !plannedNow.some((p) => p.threadId === item.threadId))];
    const ids = Object.keys(recorded);
    if (baselinePending) {
      baselinePending = false;
      log("baseline", { threads: ids.length });
      schedulePersist(); // even when empty: keeps createdAt, so a restart catches up instead of re-baselining
    }
    for (const id of ids) {
      const was = state.threads[id];
      // An unstarted cancel recorded on its own, or folded into the record before it (same key, new `covers`).
      const unstartedKey =
        recorded[id].outcome === "unstarted" ? recorded[id].key : was?.key === recorded[id].key && recorded[id].covers && was.covers !== recorded[id].covers ? recorded[id].covers : null;
      if (unstartedKey) {
        const live = liveById.get(id);
        log("skip-unstarted", { bot: recorded[id].bot, threadId: id, runId: live?.latestRunId ?? null });
        folds.add(id, { key: unstartedKey, status: unstartedKey.slice(0, unstartedKey.indexOf(":")), at: live?.latestRunCompletedAt ?? null, unstarted: true });
      }
      state.threads[id] = recorded[id];
      if (recorded[id].outcome === "no-config") {
        ctx.logNoConfig(recorded[id].bot, id, recorded[id].status);
      } else if (recorded[id].outcome === "duplicate") {
        log("duplicate-wake-blocked", { bot: recorded[id].bot, threadId: id, status: recorded[id].status, key: recorded[id].key });
      }
    }
    if (ids.length) schedulePersist();
    const extra = [];
    if (!baselinePass) {
      if (jobs.on) extra.push(...jobs.maintainJobHolds(tracked, config));
      extra.push(...finals.planFinalWakes(tracked, config, takeovers));
      finals.saveFinalWatch();
      extra.push(...finals.planUnwokenStalls(tracked, config, new Set(planned.map((item) => item.threadId))));
      extra.push(...delivery.planPauseWakes(paused.items, config));
    }
    // An unwoken stall stands in for whatever the planner keeps planning (and something keeps holding).
    const extraFor = new Set(extra.map((item) => item.threadId));
    // A run end (or stall) still in its settle window waits (re-checked when due).
    const send = settle.filter(planned);
    for (const item of [...hiddenSends, ...send, ...extra]) item.unstarted = delivery.endedUnstarted(item.threadId, item.key, item.payload?.status);
    const pending = hiddenSends.filter((item) => !inFlight.has(item.threadId));
    for (const item of send) {
      if (extraFor.has(item.threadId)) continue;
      // An unwoken stall that went out stands in for this turn's wake.
      const prev = state.threads[item.threadId];
      if (prev?.unwoken && runOfKey(prev.key) !== null && runOfKey(prev.key) === runOfKey(item.key)) continue;
      if (inFlight.has(item.threadId)) queued.set(item.threadId, item);
      else pending.push(item);
    }
    // Planned again on every pass, so never queued behind a delivery.
    for (const item of extra) if (!inFlight.has(item.threadId) && !pending.some((p) => p.threadId === item.threadId)) pending.push(item);
    const due = resends.planResends(tracked, takeovers);
    if ((pending.length || due.length) && !canSend()) {
      log("send-skipped-not-owner", { count: pending.length + due.length });
      return Promise.resolve();
    }
    return Promise.all([...pending.map(delivery.deliver), ...due.map(resends.resend)]).then(() => {});
  }

  return {
    applyHttpSnapshot: snapshot.applyHttpSnapshot,
    applyStreamValues: snapshot.applyStreamValues,
    evaluate,
    flushPersist,
    stats,
    liveById,
    get haveSnapshot() {
      return snapshot.haveSnapshot;
    },
  };
}
