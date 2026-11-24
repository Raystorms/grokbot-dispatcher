import { findBotConfig } from "../../state/notify-config.js";
import { deriveNotifyState, holdingWork, isHeldForPendingWork, resolveMonitorHoldMs, resolveStallMs } from "../../wake/derive.js";
import { isShellThreadSettled } from "../../shell-thread.js";
import { createPauseController } from "../../usage/pause/controller.js";
import { resolveJobHoldMs } from "../../worktree/jobs/index.js";
import { ordinalOf } from "./runs.js";
import { isSnoozeHold } from "../../thread-snooze.js";
import { HELD_STATES } from "../../state/takeover-store.js";
import { MAX_TIMER_MS, PERSIST_COALESCE_MS } from "./constants.js";
import { createDelivery } from "./delivery.js";
import { createEvaluate } from "./evaluate.js";
import { createFinals } from "./finals.js";
import { createFolds } from "./folds.js";
import { createGroups } from "./groups.js";
import { resolveGroupHoldMs } from "../../wake/group.js";
import { createJobHolds } from "./holds-jobs.js";
import { createKeepOpen } from "./keep-open.js";
import { createTaskHolds } from "./holds-tasks.js";
import { createWaits } from "./waits.js";
import { createWorktreeStall, resolveWorktreeStallMs } from "./stall-worktree.js";
import { createLimitArms } from "./limit-arms.js";
import { createNotices } from "./notices.js";
import { createResends } from "./resends.js";
import { createRetire } from "./retire.js";
import { createSettle } from "./settle.js";
import { createCap } from "./cap.js";
import { createSnapshot } from "./snapshot.js";
import { createStepIn } from "./step-in.js";
import { resolveWakePolicy } from "../../wake/policy.js";
import { isBusy } from "../../wake/statuses.js";
import { threadInstanceId } from "../../wake/usage.js";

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
 *   newer run that has started is not sent; either is folded into the next wake (`foldedEnds`, folds.js). So are
 *   notices the bot needn't act on (notices.js): a compaction's end, a `limit` stop T3 resumes by itself and a
 *   low-usage pause the watcher resumes; one whose resume never comes is sent after all.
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
 *   goes out as usual. Derived from timestamps, so a restart catches up on it like any other state. A thread in a
 *   deliberate wait (a timed sleep, a low-usage pause, a usage-limit or account reset; waits.js) stalls only a stall
 *   window after it was expected to resume: no stall of any kind (pending-work, unwoken, worktree) while it waits.
 * - A completed, stalled, job-running or error wake carries a `result` block (lib/wake/result.js),
 *   built just before the POST from the thread projection and `headCommit`; a wake never waits on it failing.
 * - Background jobs (on when `listProcesses` is given): a completed wake waits while processes the
 *   turn started still run from the thread's worktree (lib/worktree/jobs/index.js), and goes out with what
 *   ran once they exit. Past the cap (GROKBOT_DISPATCHER_JOB_HOLD_MINUTES) a `job-running` wake goes out instead,
 *   at most once per cap length. Kept in the state file (`jobHolds`), so a restart picks it up.
 * - Any finished, unsettled thread that got no wake for its turn gets a `stalled` one (`unwoken`)
 *   after the stall window, whatever held it: a hold nobody thought of costs one late wake.
 * - At most one wake per (thread, run, status) ever goes out (see wakeId in lib/wake/payload.js), across restarts too:
 *   the wakes sent are kept in the state file (`woken`). A state that comes back after another was recorded over
 *   it, or that a restart plans again, is recorded as `duplicate` and logged (`duplicate-wake-blocked`), not sent.
 *   Only a re-send may repeat one.
 * - A thread idle and unsettled for a day gets one `idle-unsettled` reminder, only when its latest turn's end never
 *   reached the bot (a delivery given up on, a turn from before the watcher started): one the bot was told of is
 *   left alone however long it sits (see deriveNotifyState).
 * - A thread settled while its last turn ran across a watcher restart (or ended while no watcher
 *   ran) gets one `final` wake for that turn's end, settled or not. `lastSeenAt` in the state file
 *   (and the previous watcher's pid record) says when the previous watcher last heard from T3.
 * - Wake groups (groups.js): a member's `completed` is held while another member of its group still works, and the
 *   next wake for any member carries every held one (`group`); one held past the group hold cap goes out by itself.
 * - A settle is never the thread moving on: a thread T3 settles (its PR merged in the last turn) with an end the bot
 *   hasn't heard of, however that end was held (settle window, pool, group, pending work, jobs), gets it as one `final`
 *   wake, which also carries the ends folded for it (finals.js watchSettles).
 * - A thread that is done (settled; a CLI backend's archived session too) moves to the Settled section once nothing
 *   is left to do for it, and back when it is unsettled (retire.js): the rest of a pass sees only the active ones.
 * - A thread the bot keeps open (`keep-open`) that its backend settled by itself (T3, when its PR merges) is unsettled
 *   at that point instead (keep-open.js, through deps.reopenThread), so it stays active.
 *
 * @param {object} deps
 * @param {{ createdAt?: string, threads: Record<string, object> }} deps.state persisted notify state (mutated)
 * @param {boolean} deps.baseline state file is new: record current states without sending
 * @param {() => boolean | void} deps.persist write the state file now (false: the write failed); the core coalesces its
 *   calls (flushPersist writes what is pending)
 * @param {number} [deps.persistCoalesceMs] how long changes are gathered into one write (PERSIST_COALESCE_MS)
 * @param {() => boolean} [deps.ownsState] false once another watcher owns the state file: a gathered write is dropped
 * @param {() => { bot: string, threadId: string }[]} deps.readTracked
 * @param {() => object} deps.readConfig
 * @param {(entry: object, payload: object) => Promise<object>} deps.post deliver one payload to the bot's
 *   entry (the process passes deliverWake, lib/notify-send.js); `{ ok, status?, attempts, permanent?, error? }`
 * @param {(event: string, fields?: object) => void} deps.log
 * @param {() => boolean} [deps.canSend] false when another watcher owns the pid file
 * @param {boolean} [deps.dryRun] log would-be notifies for every tracked bot, never POST
 * @param {{ threads: Record<string, object> }} [deps.settled] the Settled section (this backend's Settled threads in lib/state/thread-store.js; mutated)
 * @param {(threadId: string) => Promise<unknown>} [deps.reopenThread] unsettle a thread in its backend (the worker's
 *   organize.unsettle); left out (a dry run), a kept-open thread is left settled
 * @param {(threadId: string) => Promise<unknown>} [deps.settleThread] settle it again (a bot's `settle` that landed while
 *   that unsettle was on its way)
 * @param {(threadId: string) => boolean} [deps.isKeptOpen] the thread store's keep-open mark as it is now
 * @param {() => boolean | void} [deps.persistSettled] write the Settled section now (it changes rarely: a thread moving in
 *   or out); false: not written (failed, or a successor owns the files)
 *
 * Takeover detection (on when `fetchProjection` is given): a new user message in a bot's thread
 * that no bot sent and that answers nothing pending means the user stepped in. The thread is paused
 * silently (no wake says so) and its notifications are held (states recorded, not sent) until it is
 * handed back. See lib/takeover.js.
 * @param {(threadId: string) => Promise<object>} [deps.fetchProjection]
 * @param {(threadId: string) => { messages: Map<string, string>, waiting?: Set<string>, seen?: Map<string, Set<string>> }} [deps.readSent]
 *   every bot's sent log for the thread; `waiting`/`seen` are keyed by lower-case bot name
 * @param {(bot: string, threadId: string) => string | null} [deps.lastReadAt] when the bot last ran `read` on the thread
 * @param {(bot: string) => Record<string, string>} [deps.readAtOf] the same for all of the bot's threads at once (one read)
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
 * @param {() => object} [deps.readSettings] settings.json (lib/state/settings.js readSettings), read on every pass for
 *   its `wakePoolSeconds`: the pool window of a bot that set none (else DEFAULT_POOL_SECONDS)
 * @param {(threadId: string) => Promise<object>} [deps.fetchResultProjection] projection for a wake's
 *   result block (defaults to fetchProjection)
 * @param {boolean} [deps.answersRequests] false: the backend takes no answers to approvals from grokbot-dispatcher
 *   (the user answers them where the session runs), so an approval wake says `needs: "user"` and is never re-sent
 * @param {(where: { worktreePath?: string, branch?: string }) => Promise<string | null>} [deps.headCommit]
 * @param {(url: string) => Promise<object | null>} [deps.prStatusForWake] a result wake's PR status (`result.pr`,
 *   lib/repo/checks.js createWakePrStatusReader); never rejects
 * @param {(threadId: string) => string[]} [deps.recordedPrUrls] the PR links the thread store has for a thread (a wake
 *   whose turn names none still gets its PR's status)
 * @param {() => Promise<object[] | null>} [deps.listProcesses] process table for background jobs (null: can't tell)
 * @param {(recs: object[], onEvent: (e: object) => void) => ({ stop: () => void } | null)} [deps.watchJobExits]
 * @param {() => number[]} [deps.excludePids] the watcher's own pids (never a job)
 * @param {number} [deps.jobHoldMs] fixed job-hold cap; otherwise resolveJobHoldMs(deps.env, notify config)
 * @param {number} [deps.groupHoldMs] fixed wake-group hold cap; otherwise resolveGroupHoldMs(deps.env, notify config)
 * @param {string | null} [deps.previousSeenAt] when the previous watcher last heard from T3 (its pid record)
 * @param {(instanceId: string | null, opts?: { exact?: boolean }) => Promise<object>} [deps.usageForWake] the `usage`
 *   block each POST carries (createUsageReader().forWake); without it payloads are sent as built. The low-usage pause
 *   asks it with `exact: true` (unrounded percents)
 *
 * Low-usage pause (on with usageForWake, fetchProjection, messageIds, deliveryFor, sendMessage and recordSent;
 * see lib/usage/pause/controller.js): a thread with a 5-hour or weekly threshold (`pauseAt`, `pauseAtWeekly`: its launch
 * record, the bot's default or the dispatcher's) is asked to wrap up once a window's usage left drops below that window's,
 * compacted when the turn ends, woken as
 * `paused-low-usage` and resumed at the reset time.
 * @param {() => { commandId: string, messageId: string }} [deps.messageIds] fresh ids for one message (events.messageIds)
 * @param {(projection: object) => Promise<{ mode: string, delivery?: object }>} [deps.deliveryFor] how a message
 *   reaches the thread's running turn (events.deliveryFor)
 * @param {(threadId: string, message: object) => Promise<object>} [deps.sendMessage] send one message (events.message)
 * @param {(bot: string, threadId: string, messageId: string) => void} [deps.recordSent] record a message
 *   the watcher sends for a bot (its sent log), so it is never taken for the user stepping in
 * @param {(bot: string, threadId: string, messageId: string) => void} [deps.forgetSent] take back a recorded id
 *   whose message the backend then didn't send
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
 * (the settle window), folds.js (`foldedEnds`), groups.js (wake groups), notices.js (wakes folded into the next one), holds-tasks.js,
 * holds-jobs.js, limit-arms.js, finals.js (final and unwoken wakes), step-in.js (takeover) and retire.js (the
 * Settled section). This file
 * keeps the state-file writes, the per-pass evaluate and the per-thread cache pruning.
 */
export function createWatcherCore(deps) {
  const { state, log } = deps;
  // The state file is written once per burst of changes (a pass, a stream chunk), not once per change.
  // The watcher flushes what is pending before each pid-record write and on exit (`watch --stop` and a
  // replacing start included: they ask it to exit, see exitWhenStopped), so the file is never behind what
  // the pid record says was seen. It is not flushed after a crash, once a successor owns the file, or when
  // a watcher that doesn't answer a stop is killed on Windows: the file is then as it was a moment earlier. Written at once (persistNow) where the file must not lag what went out: a recorded wake (a
  // restart must not send it again), a change kept before it is sent, a handback (takeover.json has it).
  let persistTimer = null;
  /** @returns {boolean | undefined} false when the write failed (what deps.persist says) */
  function persistNow() {
    clearTimeout(persistTimer);
    persistTimer = null;
    return deps.persist();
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
  const groupHoldMsFor = (config) => (Number.isFinite(deps.groupHoldMs) ? deps.groupHoldMs : resolveGroupHoldMs({ env: deps.env ?? {}, config }));
  const worktreeStallMsFor = (config) => (Number.isFinite(deps.worktreeStallMs) ? deps.worktreeStallMs : resolveWorktreeStallMs({ env: deps.env ?? {}, config }));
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
    mergeWake: deps.mergeWake ?? null,
    takeoverOn: typeof deps.fetchProjection === "function",
    /** Backend's run-ordering function; defaults to T3's trailing-digit extractor. */
    runOrdinal: deps.runOrdinal ?? ordinalOf,
    liveById: new Map(),
    /** threadIds with a delivery or re-send in flight */
    inFlight: new Set(),
    /** threadId -> newest item planned while that thread's delivery was in flight */
    queued: new Map(),
    stats: { trackedThreads: 0, activeThreads: 0, settledThreads: 0, notified: 0 },
    stallMs: stallMsFor(undefined),
    jobHoldMs: jobHoldMsFor(undefined),
    monitorHoldMs: monitorHoldMsFor(undefined),
    worktreeStallMs: worktreeStallMsFor(undefined),
    groupHoldMs: groupHoldMsFor(undefined),
    /** The notify config read for this pass. */
    config: undefined,
    /** threadId -> { settledAt?, stoppedAt? }: when the bot itself settled or stopped the thread (the thread store's marks), as of this pass. */
    botMarks: new Map(),
    /** The bot's wake policy (lib/wake/policy.js) as of this pass's config. */
    wakePolicyFor: (bot) => resolveWakePolicy(ctx.config, bot, deps.wakeDefaults, ctx.poolDefault),
    /** Threads whose usual wakes wait for their pause wake (set on each pass). */
    pauseHeld: new Set(),
    /** takeover.json's entries as of the last pass (evaluate.js), by threadId */
    passTakeovers: {},
    /** Threads whose limit wake waits for their auto-resume to be armed (set on each pass). */
    armHeld: new Set(),
    evaluate: () => {},
    afterFlight: () => {},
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
    /**
     * T3 shows the thread snoozed by someone (lib/thread-snooze.js isSnoozeHold), as of the latest snapshot: the one
     * snooze check. Its wakes are held as a taken-over thread's are (wakesHeld, below: the planner, final wakes, run
     * ends looked up later, re-sends, limit arms, the pause's plan), and where a snooze differs from a takeover it is
     * asked by name: delivery (a wake planned before it landed), evaluate.js snoozedHolds (wakes decided before it),
     * groups.js (a snoozed member is out of its group; no pooled wake waits for it) and the pause and limit sends' last
     * checks (which also read the thread fresh: a message or an arm would end the hold).
     */
    isSnoozed: (threadId) => isSnoozeHold(ctx.liveById.get(threadId), nowMs()),
    /**
     * The bot's wakes for the thread are held: the user has it (its takeover entry in `takeovers`, the pass's read of
     * takeover.json) or T3 shows it snoozed (isSnoozed). The one check every place that holds wakes asks.
     */
    wakesHeld: (takeovers, threadId) => HELD_STATES.has(takeovers?.[threadId]?.state) || ctx.isSnoozed(threadId),
    /** deriveNotifyState with the watcher's clock, stall window, pending work and task activity. */
    derive: (live) =>
      deriveNotifyState(live, nowMs(), {
        pendingWork: ctx.pendingOf(live),
        stallMs: ctx.stallMs,
        monitorHoldMs: ctx.monitorHoldMs,
        activitySinceMs: ctx.tasks.activitySince(live.id),
        heldSinceMs: ctx.tasks.heldSince(live.id),
        waitUntilMs: ctx.waits.until(live),
        latestRunTold: () => ctx.delivery.toldOfRun(live.id, live.latestRunId),
      }),
    /** Run a timer-driven look at `dueMs` (one per thread and deadline; the poll is the fallback). */
    scheduleAt(timers, threadId, dueMs) {
      if (!(dueMs > nowMs()) || timers.get(threadId) === dueMs) return;
      timers.set(threadId, dueMs);
      deps.later?.(Math.min(dueMs - nowMs() + 50, MAX_TIMER_MS), () => {
        if (timers.get(threadId) === dueMs) timers.delete(threadId);
        ctx.evaluate();
      });
    },
  };
  ctx.pauses = createPauseController({
    state,
    // Its writes go around the commands it sends (ids kept before they go out, results after): at once.
    persist: persistNow,
    log,
    nowMs: () => nowMs(),
    isoNow: () => isoNow(),
    later: deps.later,
    liveById: ctx.liveById,
    // Unrounded (`exact`), as the pre-launch floor reads it: 1.6% left is under a 2% threshold, though a wake shows 2%.
    usageFor:
      typeof deps.usageForWake === "function"
        ? (threadId) =>
            Promise.resolve()
              .then(() => deps.usageForWake(threadInstanceId(ctx.liveById.get(threadId)), { exact: true }))
              .then((usage) => (usage && typeof usage === "object" ? usage : null))
              .catch(() => null)
        : undefined,
    fetchProjection: deps.fetchProjection,
    messageIds: deps.messageIds,
    deliveryFor: deps.deliveryFor,
    sendMessage: typeof deps.fetchProjection === "function" ? deps.sendMessage : undefined,
    recordSent: deps.recordSent,
    forgetSent: deps.forgetSent,
    canSend: () => canSend(),
    dryRun: Boolean(deps.dryRun),
    evaluate: () => ctx.evaluate(),
    // Read fresh right before each message the pause sends: the user may have stepped in meanwhile.
    heldByUser: (threadId) => ctx.stepIn.heldByUser(threadId),
    snoozed: (threadId) => ctx.isSnoozed(threadId),
    heldForWork: (live) => ctx.isHeld(live),
    reviveEnd: (threadId, runId) => ctx.snapshot.reviveEnd(threadId, runId),
    runOrdinal: ctx.runOrdinal,
  });
  /** threadId -> completed wake held for background jobs (persisted, see maintainJobHolds) */
  state.jobHolds ??= {};
  /** threadId -> stall decided for its run (persisted, so a restart doesn't re-send). */
  state.worktreeStalls ??= {};
  ctx.snapshot = createSnapshot(ctx);
  ctx.tasks = createTaskHolds(ctx);
  ctx.waits = createWaits(ctx);
  ctx.jobs = createJobHolds(ctx);
  ctx.worktreeStall = createWorktreeStall(ctx);
  ctx.limits = createLimitArms(ctx);
  ctx.finals = createFinals(ctx);
  ctx.stepIn = createStepIn(ctx);
  ctx.delivery = createDelivery(ctx);
  ctx.folds = createFolds(ctx);
  ctx.groups = createGroups(ctx);
  ctx.notices = createNotices(ctx);
  ctx.settle = createSettle(ctx);
  ctx.cap = createCap(ctx);
  ctx.resends = createResends(ctx);
  ctx.keepOpen = createKeepOpen(ctx);
  ctx.retire = createRetire(ctx);
  const evaluate = createEvaluate(ctx, { initialBaseline: Boolean(deps.baseline), stallMsFor, jobHoldMsFor, monitorHoldMsFor, worktreeStallMsFor, groupHoldMsFor });

  return {
    applyHttpSnapshot: ctx.snapshot.applyHttpSnapshot,
    applyStreamValues: ctx.snapshot.applyStreamValues,
    evaluate,
    flushPersist,
    stats: ctx.stats,
    liveById: ctx.liveById,
    /**
     * The wake group `threadId` is in, as of the last pass, when `bot` folds its groups' merges (`groupMerges`):
     * `{ name, members, waiting, holdMs }`, else null (lib/watcher/merge-watch.js holds the group's merges on it).
     */
    mergeGroupOf: (threadId, bot) => ctx.groups.mergeGroupOf(threadId, bot),
    /**
     * Whether this core is about to send (or will send on settle) a completed or final wake for `threadId` that can
     * fold a succeeded `merge` block into itself (lib/watcher/merge-watch.js). Pure read.
     * Returns `"pending"` when a foldable wake is already in flight, queued, settling, job-held, or ready to fire on
     * settle; `"busy"` when a watched/settled thread is still mid-turn (bounded by `foldWaitMs`); or `false`.
     */
    willWakeThread(threadId, bot) {
      if (!threadId) return false;
      if (ctx.config && !ctx.isConfigured(ctx.config, bot)) return false;
      if (ctx.wakesHeld(ctx.passTakeovers, threadId)) return false;
      if (ctx.retire.isSettled(threadId) && !ctx.finals.isWatched(threadId)) return false;
      if (ctx.delivery.isFoldableInFlight(threadId)) return "pending";
      const q = ctx.queued.get(threadId);
      if (q && (q.final || q.payload?.status === "completed")) return "pending";
      const watched = ctx.finals.isWatched(threadId);
      // Untracked threads with a stale cached snapshot will never be planned a wake.
      if (!watched && !ctx.activeIds?.includes(threadId)) return false;
      const live = ctx.liveById.get(threadId);
      if (watched) {
        if (!live || live.deletedAt) return false;
        return isBusy(live) ? "busy" : ctx.finals.wouldWakeOnSettle(bot, threadId, live) ? "pending" : false;
      }
      if (state.settling?.[threadId] || state.jobHolds?.[threadId]) return "pending";
      if (!live || live.deletedAt) return false;
      if (isBusy(live)) return isShellThreadSettled(live) ? "busy" : false;
      // An unsettled thread with a pending question/approval plans that wake, not `completed`, so it cannot fold.
      if (!isShellThreadSettled(live) && ctx.derive(live)?.status !== "completed") return false;
      return ctx.finals.wouldWakeOnSettle(bot, threadId, live) ? "pending" : false;
    },
    /**
     * Nothing for this core to do right now (the auto-update waits for it, lib/watcher/self-update.js): no wake in
     * flight, queued, waiting out a settle window or held for a pool, no user message being
     * classified, and no active thread mid-turn.
     */
    idle() {
      if (ctx.inFlight.size || ctx.queued.size || Object.keys(state.settling ?? {}).length || ctx.stepIn.busy()) return false;
      for (const threadId of ctx.activeIds ?? []) {
        const live = ctx.liveById.get(threadId);
        if (live && !live.deletedAt && isBusy(live)) return false;
      }
      return !ctx.groups.poolHolding() && !ctx.cap.holding(ctx.activeIds ?? []) && !ctx.mergeWake?.holding?.();
    },
    get haveSnapshot() {
      return ctx.snapshot.haveSnapshot;
    },
  };
}
