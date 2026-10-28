import { findBotConfig, notifyUserName } from "./notify-config.js";
import {
  APPROVAL_STATUS,
  buildNotifyPayload,
  deriveNotifyState,
  hasDelegatedTaskPending,
  isHeldForDelegatedTask,
  isLimitStopped,
  isShellThreadSettled,
  limitAutoResumeArmed,
  JOB_RUNNING_STATUS,
  LIMIT_STATUS,
  recordCovers,
  STALLED_STATUS,
  stallSinceMs,
  planNotifications,
  QUESTION_STATUS,
  resolveStallMs,
  runLimitStop,
  TERMINAL_RUN_STATUSES,
  wakeReason,
} from "./watcher/core/planning.js";
import { classifyNewUserMessages, HELD_STATES, STEPPED_IN_STATUS } from "./takeover.js";
import { approvalBlock, buildWakeResult, wantsResult } from "./wake-result.js";
import { threadInstanceId } from "./wake-usage.js";
import { createPauseController, PAUSED_STATUS } from "./usage-pause.js";
import { findWorktreeJobs, JOB_START_GRACE_MS, jobRecord, resolveJobHoldMs, summarizeJobs, updateJobSample } from "./worktree-jobs.js";

/** Longest setTimeout delay (32-bit milliseconds); a stall window is far below it. */
const MAX_TIMER_MS = 2_000_000_000;

/** Delivery rounds (each = deliverWake's own short retries) before a state is given up on. */
export const MAX_DELIVERY_ROUNDS = 3;
/** Wait before looking again at a user message the projection did not show yet. */
export const USER_RECHECK_MS = 5_000;
/** Wait before retrying a stepped-in wake whose delivery rounds all failed. */
export const STEPPED_IN_BACKOFF_MS = 5 * 60_000;
/** Look again this soon at a thread a bot is waiting on with `--wait`. */
export const BOT_WAIT_RECHECK_MS = 3_000;
/** A wake the bot hasn't `read` since is sent again this long after it was delivered… */
export const RESEND_FIRST_MS = 30 * 60_000;
/** …then this often… */
export const RESEND_EVERY_MS = 60 * 60_000;
/** …at most this many times. */
export const MAX_RESENDS = 6;
/** Look again this often at a hidden run that hasn't ended yet (e.g. still queued). */
export const HIDDEN_RUN_RECHECK_MS = 60_000;
/** Re-scan the processes of held background jobs this often (the exit watcher is the fast path). */
export const JOB_RESAMPLE_MS = 60_000;
/** A job-running wake reports a sample at most this old (else it re-scans first). */
const JOB_CAP_FRESH_MS = 15_000;
/**
 * One process-table scan (a PowerShell spawn on Windows, ~1 CPU-second) serves every hold check that
 * can use it for this long: it lists every pid, whichever thread asks. A check needing a scan that
 * started later than the cached one (see scanProcesses) scans again.
 */
export const JOB_SCAN_TTL_MS = 60_000;
/** A thread's projection read for a wake's result or approval block is reused for this long (while the thread is unchanged). */
export const RESULT_PROJECTION_TTL_MS = 5_000;
/** Write `lastSeenAt` to the state file at most this often. */
const SEEN_PERSIST_MS = 60_000;
/** State changes this close together go to the state file as one write (see schedulePersist). */
export const PERSIST_COALESCE_MS = 150;

/** A non-retryable failure: the HTTP status when there is one, else just rejected (e.g. an unknown connector). */
const rejectedOutcome = (res) => (res.status != null ? `rejected-${res.status}` : "rejected");

const BUSY_RUN_STATUSES = new Set(["preparing", "starting", "running", "waiting", "queued"]);

/**
 * Watcher decision core, free of sockets and timers so it can be tested.
 *
 * - The HTTP shell snapshot is authoritative: it replaces the view (active + archived threads),
 *   except threads the stream has already moved past its `snapshotSequence` (a slow poll must
 *   not roll a thread back to a state that was already notified).
 * - Stream snapshots only upsert. subscribeShell sends a second, empty `snapshot` right after
 *   the full one; clearing on it emptied the view and made the first-run baseline record nothing.
 * - Nothing is planned before the first HTTP snapshot.
 * - A `thread.updated` that reaches a new notifiable state is evaluated at once, so a quick
 *   completed → running (queued follow-up) transition is not lost to a later overwrite.
 * - One delivery per thread at a time, so an older state cannot land after a newer one. A state
 *   reached meanwhile is queued and sent next, even if the thread has moved on again.
 * - A run whose end the shell never showed (a queued follow-up became the latest run first) is
 *   looked up in the thread projection and its end state sent before anything newer.
 * - A bot waiting on the thread with `--wait` gets nothing until its wait ends; a state it then
 *   saw in the wait's result is recorded, not sent (see lib/sent-log.js).
 * - A wake the bot has not `read` since is re-sent (`resend: n`) after RESEND_FIRST_MS, then every
 *   RESEND_EVERY_MS, at most MAX_RESENDS times, while the thread is still in that state, unsettled
 *   and not paused.
 * - A completion held for a delegated task goes out as `stalled` once the thread has shown no
 *   activity (run end, or a change in its pending tasks) for the stall window. Derived from
 *   timestamps, so a restart catches up on it like any other state.
 * - A completed, stalled, job-running or error wake carries a `result` block (lib/wake-result.js),
 *   built just before the POST from the thread projection and `headCommit`; a wake never waits on it
 *   failing.
 * - Background jobs (on when `listProcesses` is given): a completed wake waits while processes the
 *   turn started still run from the thread's worktree (lib/worktree-jobs.js), and goes out with what
 *   ran once they exit. Past the cap (GROKBOT_DISPATCHER_JOB_HOLD_MINUTES) a `job-running` wake goes out instead,
 *   at most once per cap length. Kept in the state file (`jobHolds`), so a restart picks it up.
 * - Any finished, unsettled thread that got no wake for its turn gets a `stalled` one (`unwoken`)
 *   after the stall window, whatever held it: a hold nobody thought of costs one late wake.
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
 * @param {Record<string, string | undefined>} [deps.env] for GROKBOT_DISPATCHER_STALL_MINUTES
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
 * lib/usage-pause.js): a thread with a `pauseAt` threshold (its launch record, or the bot's default) is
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
 */
export function createWatcherCore(deps) {
  const { state, readTracked, readConfig, log } = deps;
  // The state file is written once per burst of changes (a pass, a stream chunk), not once per change.
  // The watcher flushes what is pending before each pid-record write and on exit, so the file is never
  // behind what the pid record says was seen; a write lost to a hard kill leaves it as it was a moment
  // earlier. Written at once (persistNow) where the file must not lag what went out: a recorded wake (a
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
  const { post } = deps;
  /**
   * Every POST carries the usage left (`usage`, lib/wake-usage.js), read when it is sent so a re-send
   * has fresh numbers. Read before a send's last checks (settled, handed back, paused, read), so a
   * state that went stale while it was read is not sent. The reader is bounded and never fails;
   * anything else wrong sends the wake without it.
   */
  const usageFor = (threadId) =>
    typeof deps.usageForWake !== "function"
      ? Promise.resolve(null)
      : Promise.resolve()
          .then(() => deps.usageForWake(threadInstanceId(liveById.get(threadId))))
          .then((usage) => (usage && typeof usage === "object" ? usage : null))
          .catch(() => null);
  const withUsage = (payload, usage) => (usage ? { ...payload, usage } : payload);
  const canSend = deps.canSend ?? (() => true);
  const dryRun = Boolean(deps.dryRun);
  const takeoverOn = typeof deps.fetchProjection === "function";
  const nowMs = () => (deps.now ? deps.now() : Date.now());
  state.userSeen ??= {};
  /** threadId -> { runId, at }: when a hold for a delegated task was first seen (see noteTaskActivity) */
  state.holdSeen ??= {};
  /** threadIds whose new user messages are being classified */
  const userChecks = new Set();
  /** threadId -> { attempts, notBefore }: classification to look at again (projection behind, or failed) */
  const userCheckRetry = new Map();
  /** threadId -> handbacks applied; work started before a handback must not undo it */
  const handbackGen = new Map();
  const steppedInFlight = new Set();
  const steppedInRounds = new Map();
  const liveById = new Map();
  const pauses = createPauseController({
    state,
    // Its writes go around the commands it sends (ids kept before they go out, results after): at once.
    persist: persistNow,
    log,
    nowMs: () => nowMs(),
    isoNow: () => isoNow(),
    later: deps.later,
    liveById,
    usageFor: typeof deps.usageForWake === "function" ? (threadId) => usageFor(threadId) : undefined,
    fetchProjection: deps.fetchProjection,
    dispatchCommand: typeof deps.fetchProjection === "function" ? deps.dispatchCommand : undefined,
    recordSent: deps.recordSent,
    canSend: () => canSend(),
    dryRun: Boolean(deps.dryRun),
    evaluate: () => evaluate(),
    // Read fresh right before each message the pause sends: the user may have stepped in meanwhile.
    heldByUser: (threadId) => heldByUser(threadId),
  });
  /** The user has the thread, or may: stepped in, or a user message not classified yet (it may be the user stepping in). */
  function heldByUser(threadId) {
    if (!takeoverOn) return false;
    if (userChecks.has(threadId) || userCheckRetry.has(threadId)) return true;
    const seen = state.userSeen[threadId];
    if (seen !== undefined && newer(liveById.get(threadId)?.latestUserMessageAt, seen)) return true;
    try {
      return HELD_STATES.has(deps.readTakeovers().threads[threadId]?.state);
    } catch {
      return true;
    }
  }
  /** Threads whose usual wakes wait for their pause wake (set on each pass). */
  let pauseHeld = new Set();
  /** Threads whose limit wake waits for their auto-resume to be armed (set on each pass). */
  let armHeld = new Set();
  const inFlight = new Set();
  /** threadId -> newest item planned while that thread's delivery was in flight */
  const queued = new Map();
  /** threadId -> sequence of the version in liveById (or of its removal) */
  const seqById = new Map();
  const failedRounds = new Map();
  /** threadId -> { runId, busy } of the latest run last seen */
  const lastRun = new Map();
  /** threadId -> runs that ended unseen behind a newer run, oldest first */
  const hiddenEnds = new Map();
  /** threadIds with a pending re-check while a bot waits on them */
  const waitRecheck = new Set();
  /** threadId -> run whose completed wake is being held for a delegated task (logged once) */
  const heldForTask = new Map();
  /** threadId -> completion keys (`completed:<runId>`) seen held for a delegated task (see put), newest last */
  const heldSeen = new Map();
  const markHeld = (threadId, key) => {
    const keys = heldSeen.get(threadId) ?? new Set();
    keys.delete(key);
    keys.add(key);
    while (keys.size > 20) keys.delete(keys.values().next().value);
    heldSeen.set(threadId, keys);
  };
  /** threadId -> { runId, sig, atMs }: pending delegated tasks of a held completion, and when they last changed */
  const taskActivity = new Map();
  /** threadId -> stall deadline (ms) a re-check is scheduled for */
  const stallTimers = new Map();
  const stallMsFor = (config) => (Number.isFinite(deps.stallMs) ? deps.stallMs : resolveStallMs({ env: deps.env ?? {}, config }));
  let stallMs = stallMsFor(undefined);
  const activitySince = (threadId) => {
    const a = taskActivity.get(threadId);
    return a && a.runId === liveById.get(threadId)?.latestRunId ? a.atMs : undefined;
  };
  const heldSince = (threadId) => {
    const a = taskActivity.get(threadId);
    return a && a.runId === liveById.get(threadId)?.latestRunId ? a.seenMs : undefined;
  };
  /** deriveNotifyState with the watcher's clock, stall window and task activity. */
  const derive = (live) =>
    deriveNotifyState(live, nowMs(), { stallMs, activitySinceMs: activitySince(live.id), heldSinceMs: heldSince(live.id) });
  const noteTaskActivity = (thread) => {
    const sig = (thread.pendingBackgroundTasks ?? [])
      .filter((t) => t?.kind === "subagent")
      .map((t) => String(t.taskId ?? t.childThreadId ?? ""))
      .sort()
      .join("|");
    const prev = taskActivity.get(thread.id);
    // First sight of this held run: the run's own end time counts (also after a restart).
    if (!prev || prev.runId !== thread.latestRunId) {
      // When the hold was first seen is kept in the state file: for a thread without timestamps it is
      // all the window counts from, and a restart must not start it over.
      const saved = state.holdSeen[thread.id];
      // A saved time in the future (the clock went back) is not usable: start over from now.
      const seenMs = saved?.runId === thread.latestRunId && Number.isFinite(saved.at) && saved.at <= nowMs() ? saved.at : nowMs();
      if (saved?.at !== seenMs) {
        state.holdSeen[thread.id] = { runId: thread.latestRunId, at: seenMs };
        schedulePersist();
      }
      taskActivity.set(thread.id, { runId: thread.latestRunId, sig, atMs: undefined, seenMs });
    }
    else if (prev.sig !== sig) taskActivity.set(thread.id, { ...prev, sig, atMs: nowMs() });
  };
  let baselinePending = Boolean(deps.baseline);
  let haveSnapshot = false;
  const stats = { trackedThreads: 0, notified: 0 };

  /** threadId -> completed wake held for background jobs (persisted, see maintainJobHolds) */
  state.jobHolds ??= {};
  const jobsOn = typeof deps.listProcesses === "function";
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
  /** threadId -> { sig, atMs, promise }: the projection read for a wake's result or approval block */
  const resultProjections = new Map();
  /** The thread's projection for a wake's result or approval block, read at most once per RESULT_PROJECTION_TTL_MS while the thread is unchanged. */
  function resultProjection(fetch, threadId) {
    const live = liveById.get(threadId) ?? {};
    // A new run, a new state or a new request is a different thing to read: only the same state is shared
    // (a completed wake and the stalled one that follows it).
    const sig = [live.latestRunId, live.status, live.activeRunId, live.pendingRuntimeRequest?.id, live.latestRunCompletedAt, live.updatedAt].join("|");
    const hit = resultProjections.get(threadId);
    if (hit && hit.sig === sig && nowMs() - hit.atMs < RESULT_PROJECTION_TTL_MS) return hit.promise;
    const entry = { sig, atMs: nowMs(), promise: null };
    const forget = () => {
      if (resultProjections.get(threadId) === entry) resultProjections.delete(threadId);
    };
    entry.promise = Promise.resolve()
      .then(() => fetch(threadId))
      .then(
        (projection) => {
          if (!projection) forget();
          return projection;
        },
        (e) => {
          forget();
          throw e;
        },
      );
    resultProjections.set(threadId, entry);
    return entry.promise;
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
  const jobHoldMsFor = (config) => (Number.isFinite(deps.jobHoldMs) ? deps.jobHoldMs : resolveJobHoldMs({ env: deps.env ?? {}, config }));
  let jobHoldMs = jobHoldMsFor(undefined);

  /** threadId -> { runId, ms } a finished turn with no wake was first seen (unwoken stall) */
  const unwokenSeen = new Map();
  /** threadId -> stall deadline (ms) of an unwoken turn a re-check is scheduled for */
  const unwokenTimers = new Map();
  /** stall keys whose unwoken send was logged */
  const unwokenLogged = new Set();
  /** bots whose missing webhook config was logged: one line per bot per watcher run, not one per thread per poll */
  const noConfigLogged = new Set();
  const logNoConfig = (bot, threadId, status) => {
    if (noConfigLogged.has(bot)) return;
    noConfigLogged.add(bot);
    log("skip-no-config", { bot, threadId, status });
  };

  /** When the previous watcher last heard from T3 (before this one overwrites it). */
  const prevSeenMs = Math.max(-Infinity, ...[state.lastSeenAt, deps.previousSeenAt].map((v) => Date.parse(v ?? "")).filter(Number.isFinite));
  /**
   * threadIds that may get one final wake although settled; found on the first pass (see
   * findFinalWatch) and kept in the state file until decided, so a restart before the wake went out
   * (after `lastSeenAt` moved past the turn's end) doesn't lose it.
   */
  let finalWatch = null;
  const saveFinalWatch = () => {
    const ids = [...(finalWatch ?? [])].sort();
    const was = Array.isArray(state.finalWatch) ? [...state.finalWatch].sort() : [];
    if (ids.join("|") === was.join("|")) return;
    if (ids.length) state.finalWatch = ids;
    else delete state.finalWatch;
    schedulePersist();
  };
  // Rides along with every other write; on its own at most once a minute (the pid file has it too).
  let seenPersistedMs = nowMs();
  /** Note that T3 was heard from (written now and then, so a restart knows what it may have missed). */
  function noteSeen() {
    state.lastSeenAt = isoNow();
    if (nowMs() - seenPersistedMs >= SEEN_PERSIST_MS) {
      seenPersistedMs = nowMs();
      schedulePersist();
    }
  }

  const seqOf = (v) => (v !== null && v !== undefined && Number.isFinite(Number(v)) ? Number(v) : -Infinity);
  /** @returns {boolean} false when a newer version (or removal) is already known */
  const put = (thread, seq) => {
    if ((seqById.get(thread.id) ?? -Infinity) > seq) return false;
    liveById.set(thread.id, thread);
    seqById.set(thread.id, seq);
    trackRuns(thread);
    // Every shell version, evaluated or not: one showing the run's recovery changed ends the watcher's own ack.
    noteLimitShell(thread);
    // Remember a completed run seen held for a delegated task: a completion planned or queued
    // before that, and sent after the thread moved on, would otherwise go out for a resumed thread.
    if (thread.status === "completed" && thread.latestRunId && hasDelegatedTaskPending(thread)) {
      markHeld(thread.id, `completed:${thread.latestRunId}`);
    }
    if (isHeldForDelegatedTask(thread)) noteTaskActivity(thread);
    return true;
  };

  /**
   * T3 queues a follow-up as the new latest run while the current one still runs, so the shell
   * goes running(7) -> queued(8, active 7) -> running(8) and never shows run 7's end. A run last
   * seen busy that is no longer the latest ended (or will end) unseen.
   */
  function trackRuns(thread) {
    const prev = lastRun.get(thread.id);
    const latest = thread.latestRunId ?? null;
    const active = thread.activeRunId ?? null;
    const q = hiddenEnds.get(thread.id) ?? [];
    const enqueue = (runId) => {
      if (runId && runId !== latest && !q.some((h) => h.runId === runId)) q.push({ runId, attempts: 0, lag: 0, notBefore: 0 });
    };
    // The run still going behind a newer latest one (also on first sight, e.g. after a restart).
    enqueue(active);
    // On first sight, the runs the previous watcher still had to look up (one may have ended while it was down),
    // and the run it last saw busy as the latest: superseded while no watcher ran, its end was never seen.
    if (!prev) {
      for (const runId of state.hiddenRuns?.[thread.id] ?? []) enqueue(runId);
      enqueue(state.busyRuns?.[thread.id]);
    }
    if (prev?.busy) enqueue(prev.runId);
    for (const h of q) {
      if (active === h.runId) {
        h.seenActive = true;
        h.activeNow = true;
      } else if (h.activeNow) {
        h.activeNow = false;
        h.notBefore = 0; // just ended: look it up now
      }
    }
    // A task seen pending while a run's end is still unknown: that end is held, even if the task is
    // gone by the time the end is looked up.
    if (hasDelegatedTaskPending(thread)) for (const h of q) markHeld(thread.id, `completed:${h.runId}`);
    if (q.length) {
      q.sort((a, b) => ordinalOf(a.runId) - ordinalOf(b.runId));
      hiddenEnds.set(thread.id, q);
    }
    lastRun.set(thread.id, { runId: latest, busy: active === latest || BUSY_RUN_STATUSES.has(thread.status) });
  }

  /**
   * The runs in hiddenEnds, kept in the state file (`hiddenRuns`): one that ends while no watcher runs
   * is still looked up after a restart, when the shell no longer shows it.
   */
  function saveHiddenRuns() {
    const runs = {};
    for (const [threadId, q] of hiddenEnds) {
      const ids = q.filter((h) => !h.done).map((h) => h.runId);
      if (ids.length) runs[threadId] = ids;
    }
    if (JSON.stringify(runs) === JSON.stringify(state.hiddenRuns ?? {})) return;
    if (Object.keys(runs).length) state.hiddenRuns = runs;
    else delete state.hiddenRuns;
    schedulePersist();
  }

  /**
   * Each thread's latest run last seen busy, kept in the state file (`busyRuns`): if a newer run takes
   * its place while no watcher runs, trackRuns looks its end up after the restart.
   */
  function saveBusyRuns() {
    const runs = {};
    for (const [threadId, r] of lastRun) if (r.busy && r.runId) runs[threadId] = r.runId;
    if (JSON.stringify(runs) === JSON.stringify(state.busyRuns ?? {})) return;
    if (Object.keys(runs).length) state.busyRuns = runs;
    else delete state.busyRuns;
    schedulePersist();
  }

  /**
   * Newer states wait while the oldest hidden run has ended but its end isn't recorded yet. Not
   * while it still runs (a question or approval in it must get through) or hasn't started.
   */
  function heldByHiddenEnd(threadId) {
    const h = hiddenEnds.get(threadId)?.[0];
    return Boolean(h) && !h.waiting && liveById.get(threadId)?.activeRunId !== h.runId;
  }
  const upsert = (threads, seq) => {
    for (const t of threads ?? []) if (t?.id) put(t, seq);
  };

  function applyHttpSnapshot(shell) {
    const seq = seqOf(shell?.snapshotSequence);
    for (const id of [...seqById.keys()]) {
      if (seqById.get(id) > seq) continue; // the stream is ahead of this snapshot for that thread
      seqById.delete(id);
      liveById.delete(id);
    }
    for (const id of [...liveById.keys()]) if (!seqById.has(id)) liveById.delete(id);
    upsert(shell?.archivedThreads, seq);
    upsert(shell?.threads, seq);
    haveSnapshot = true;
    noteSeen();
  }

  /** @returns {boolean} whether a deferred evaluate is worth scheduling */
  function applyStreamValues(values) {
    let changed = false;
    for (const item of values ?? []) {
      if (item?.kind === "snapshot") {
        const seq = seqOf(item.snapshot?.snapshotSequence);
        upsert(item.snapshot?.archivedThreads, seq);
        upsert(item.snapshot?.threads, seq);
        changed = true;
      } else if (item?.kind === "thread.updated" && item.thread?.id) {
        if (!put(item.thread, seqOf(item.sequence))) continue;
        changed = true;
        const derived = derive(item.thread);
        if (derived && state.threads[item.thread.id]?.key !== derived.key) evaluate();
      } else if (item?.kind === "thread.removed" && item.threadId) {
        const seq = seqOf(item.sequence);
        if ((seqById.get(item.threadId) ?? -Infinity) > seq) continue;
        liveById.delete(item.threadId);
        seqById.set(item.threadId, seq); // tombstone: an older snapshot must not bring it back
      }
    }
    // Only once the first snapshot is in: before that, nothing seen is known to have been planned.
    if (haveSnapshot && values?.length) noteSeen();
    return changed;
  }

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
    for (const map of [handbackGen, lastRun, heldSeen, taskActivity, jobClear, unwokenSeen]) for (const id of [...map.keys()]) if (gone(id)) map.delete(id);
    for (const key of [...earlierRunJobs.keys()]) if (gone(idOf(key))) earlierRunJobs.delete(key);
    for (const key of [...dryRunLimitLogged]) {
      const id = idOf(key);
      if (gone(id) || isShellThreadSettled(liveById.get(id))) dryRunLimitLogged.delete(key);
    }
    for (const key of [...unwokenLogged]) {
      const id = idOf(key);
      const live = liveById.get(id);
      const handled = state.threads[id]?.key === key.slice(id.length + 1);
      if (gone(id) || isShellThreadSettled(live) || (live?.archivedAt != null && handled)) unwokenLogged.delete(key);
    }
    for (const [id, entry] of [...resultProjections]) {
      if (gone(id) || isShellThreadSettled(liveById.get(id)) || nowMs() - entry.atMs >= RESULT_PROJECTION_TTL_MS) resultProjections.delete(id);
    }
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
    state.threads[threadId] = entry;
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

  /** @returns {Promise<void>} settles when the deliveries started by this call finish */
  /** The watcher's first start, never later than now: a clock set back must not make every new state look old (kept, so it stays put as time moves on). */
  function notBeforeNow() {
    const created = Date.parse(state.createdAt ?? "");
    if (Number.isFinite(created) && created > nowMs()) {
      state.createdAt = isoNow();
      schedulePersist();
    }
    return state.createdAt;
  }

  function evaluate() {
    if (!haveSnapshot) return Promise.resolve();
    const tracked = readTracked();
    pruneThreadCaches(tracked);
    stats.trackedThreads = tracked.length;
    const config = readConfig();
    stallMs = stallMsFor(config);
    jobHoldMs = jobHoldMsFor(config);
    if (finalWatch === null) {
      finalWatch = deps.baseline ? new Set() : findFinalWatch(tracked);
      saveFinalWatch();
    }
    const baselinePass = baselinePending;
    const takeovers = takeoverOn ? scanUserMessages(tracked, config) : {};
    // Before the planner: a turn the pause took over holds the thread's usual wake in this pass.
    const paused = baselinePending
      ? { hold: new Set(), items: [] }
      : pauses.plan(tracked, config, takeovers, (id) => HELD_STATES.has(takeovers[id]?.state) || userChecks.has(id) || userCheckRetry.has(id));
    pauseHeld = paused.hold;
    // Before the planner: a limit stop is armed to resume before its wake goes out, so the wake says so.
    armHeld = baselinePending ? new Set() : planLimitArms(tracked, takeovers);
    // Before the planner: a run end recorded here unblocks the thread's newer state in this pass.
    const hiddenSends = haveSnapshot && !baselinePending ? planHiddenEnds(tracked, config, takeovers) : [];
    saveHiddenRuns();
    saveBusyRuns();
    const { send, record: recorded } = planNotifications({
      tracked,
      liveById,
      state,
      baseline: baselinePending,
      notBefore: notBeforeNow(),
      nowIso: isoNow(),
      stallMs,
      activitySince,
      heldSince,
      isConfigured: (bot) => dryRun || Boolean(findBotConfig(config, bot)),
      hold: (threadId) =>
        userChecks.has(threadId) || userCheckRetry.has(threadId) || heldByHiddenEnd(threadId) || pauseHeld.has(threadId) || armHeld.has(threadId)
          ? "checking"
          : HELD_STATES.has(takeovers[threadId]?.state)
            ? "paused"
            : null,
    });
    logDelegatedHolds(tracked);
    const ids = Object.keys(recorded);
    if (baselinePending) {
      baselinePending = false;
      log("baseline", { threads: ids.length });
      schedulePersist(); // even when empty: keeps createdAt, so a restart catches up instead of re-baselining
    }
    for (const id of ids) {
      state.threads[id] = recorded[id];
      if (recorded[id].outcome === "no-config") {
        logNoConfig(recorded[id].bot, id, recorded[id].status);
      }
    }
    if (ids.length) schedulePersist();
    const extra = [];
    if (!baselinePass) {
      if (jobsOn) extra.push(...maintainJobHolds(tracked, config));
      extra.push(...planFinalWakes(tracked, config, takeovers));
      saveFinalWatch();
      extra.push(...planUnwokenStalls(tracked, config, new Set(send.map((item) => item.threadId))));
      extra.push(...planPauseWakes(paused.items, config));
    }
    // An unwoken stall stands in for whatever the planner keeps planning (and something keeps holding).
    const extraFor = new Set(extra.map((item) => item.threadId));
    for (const item of [...hiddenSends, ...send, ...extra]) item.unstarted = endedUnstarted(item.threadId, item.key, item.payload?.status);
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
    const resends = planResends(tracked, takeovers);
    if ((pending.length || resends.length) && !canSend()) {
      log("send-skipped-not-owner", { count: pending.length + resends.length });
      return Promise.resolve();
    }
    return Promise.all([...pending.map(deliver), ...resends.map(resend)]).then(() => {});
  }

  /** Log (once per run) a completed run whose wake waits for a delegated task, and its release. */
  function logDelegatedHolds(tracked) {
    for (const { bot, threadId } of tracked) {
      const live = liveById.get(threadId);
      const held =
        live && !live.deletedAt && !isShellThreadSettled(live) && isHeldForDelegatedTask(live)
          ? live.latestRunId
          : null;
      const was = heldForTask.get(threadId);
      if (held && was !== held) {
        heldForTask.set(threadId, held);
        log("hold-delegated-task", { bot, threadId, runId: held, stallMin: Math.round(stallMs / 60_000) });
      } else if (!held && was) {
        heldForTask.delete(threadId);
        log("release-delegated-task", { bot, threadId, runId: was, status: live?.status ?? null });
      }
      if (held) scheduleStallCheck(threadId, live);
      else {
        stallTimers.delete(threadId);
        if (live && state.holdSeen[threadId]) {
          delete state.holdSeen[threadId];
          schedulePersist();
        }
      }
    }
  }

  /** Look again right when a held completion's stall window ends (the poll is the fallback). */
  function scheduleStallCheck(threadId, live) {
    const since = stallSinceMs(live, { activitySinceMs: activitySince(threadId), heldSinceMs: heldSince(threadId) }, nowMs());
    const deadline = since + stallMs;
    if (!(deadline > nowMs()) || stallTimers.get(threadId) === deadline) return;
    stallTimers.set(threadId, deadline);
    // Capped: a longer delay would overflow setTimeout's 32-bit limit and fire at once.
    deps.later?.(Math.min(deadline - nowMs() + 50, MAX_TIMER_MS), () => {
      if (stallTimers.get(threadId) === deadline) stallTimers.delete(threadId);
      evaluate();
    });
  }

  /** Run a timer-driven look at `dueMs` (one per thread and deadline; the poll is the fallback). */
  function scheduleAt(timers, threadId, dueMs) {
    if (!(dueMs > nowMs()) || timers.get(threadId) === dueMs) return;
    timers.set(threadId, dueMs);
    deps.later?.(Math.min(dueMs - nowMs() + 50, MAX_TIMER_MS), () => {
      if (timers.get(threadId) === dueMs) timers.delete(threadId);
      evaluate();
    });
  }

  const isBusy = (live) => live.activeRunId != null || BUSY_RUN_STATUSES.has(live.status);

  /** The run a recorded state is about (`<status>:<runId>`, `job-running:<runId>#<n>`), else null. */
  function runOfKey(key) {
    const sep = typeof key === "string" ? key.indexOf(":") : -1;
    if (sep < 0) return null;
    const kind = key.slice(0, sep);
    if (kind === JOB_RUNNING_STATUS) return key.slice(sep + 1).replace(/#\d+$/, "");
    return RUN_KEYED.has(kind) ? key.slice(sep + 1) : null;
  }

  // ---- Limit auto-resume -----------------------------------------------------------------------

  const armOn = typeof deps.armLimitResume === "function";
  /** Would-be changes a dry run has logged (`threadId|runId|kind`). */
  const dryRunLimitLogged = new Set();
  /** threadId -> the run whose arm (or disarm) is being sent */
  const armInFlight = new Map();
  /** Refusals of the default arm about the thread itself: final for the run. */
  const ARM_REFUSALS = new Set(["not-limited", "no-reset-time", "moved-on", "already-set"]);
  /** After a change of the watcher's lands, T3's shell is given this long to show it before it is acted on again. */
  const ARM_SETTLE_MS = 60_000;
  /** At most this many corrections (a disarm, or an arm again) per run: never a fight with someone else's changes. */
  const MAX_CORRECTIONS = 3;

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
      const userHas = HELD_STATES.has(takeovers[threadId]?.state) || heldByUser(threadId);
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
        if (typeof resetAt === "string" && resetAt && !live.pendingRuntimeRequest?.id && !userHas && !state.pauses?.[threadId]) kind = "arm";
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
      if (!canSend()) continue;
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
    (armInFlight.get(threadId) === runOfKey(key) || armHeld.has(threadId));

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
      ...(kind !== "arm" ? { corrections: (rec.corrections ?? 0) + 1 } : {}),
      change: kind,
    });
    armInFlight.set(threadId, runId);
    // Checked again right before it goes out: only while this watcher owns sending, the opt-out still says so,
    // and (an arm) the user doesn't have the thread.
    const stillWanted = disarm
      ? () => canSend() && optedOut(threadId) === true
      : () => canSend() && optedOut(threadId) === false && !heldByUser(threadId);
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
            ...(kind === "arm" ? { fails: 0 } : { correctionFails: 0 }),
            notBefore: null,
            settleUntil: nowMs() + ARM_SETTLE_MS,
          });
          deps.later?.(ARM_SETTLE_MS + 50, () => evaluate());
        },
        (e) => {
          const code = e?.code ?? null;
          if (code === "cancelled") {
            // Not sent (opted the other way, the user has the thread, or no longer the sending watcher): looked at again.
            update({ notBefore: nowMs() + USER_RECHECK_MS });
            deps.later?.(USER_RECHECK_MS, () => evaluate());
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
          deps.later?.(USER_RECHECK_MS, () => evaluate());
        },
      )
      .finally(() => {
        armInFlight.delete(threadId);
        evaluate();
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

  // ---- Background jobs -------------------------------------------------------------------------

  const jobHoldActive = (threadId, runId) => {
    const jh = state.jobHolds[threadId];
    return Boolean(jh) && !jh.releasedAt && (runId === undefined || jh.runId === runId);
  };

  /**
   * The completed wake waits for background jobs: true while a scan for them runs or they run. Only
   * the latest run's `completed` in a worktree, never a final wake.
   */
  /** threadId|key -> whether an earlier run's completion (seen once the thread moved on) left jobs running */
  const earlierRunJobs = new Map();

  /**
   * An earlier run's completion delivered after the thread moved on to a newer run (a queued follow-up):
   * if it left jobs running, it is not sent ("drop"), as the newer run's end is the wake and is held
   * for the same jobs. "wait" while the scan runs, "send" otherwise.
   */
  function earlierRunJobCheck(item, current) {
    if (!jobsOn || item.final || item.payload.status !== "completed" || !current?.worktreePath) return "send";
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
    let exclude = [];
    try {
      exclude = deps.excludePids?.() ?? [];
    } catch {
      exclude = [];
    }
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
        evaluate();
      });
    return "wait";
  }

  function heldForJobs(item, current) {
    if (!jobsOn || item.final || item.payload.status !== "completed" || !current?.worktreePath) return false;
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
    let exclude = [];
    try {
      exclude = deps.excludePids?.() ?? [];
    } catch {
      exclude = [];
    }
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
        state.jobHolds[threadId] = { bot, key, runId, since: new Date(Math.max(scanStart, requestedMs)).toISOString(), sampledAt: at, capWakes: 0, procs: jobs.map((p) => ({ ...jobRecord(p), sampledAt: at })) };
        schedulePersist();
        const roots = jobs.filter((p) => p.pid === p.rootPid);
        log("hold-background-jobs", { bot, threadId, runId, jobs: roots.length, processes: jobs.length, pids: roots.slice(0, 10).map((p) => p.pid), capMin: Math.round(jobHoldMs / 60_000) });
      })
      .catch((e) => {
        // Can't tell: send it (a wake too early beats none).
        log("job-scan-failed", { bot, threadId, error: e?.message ?? String(e) });
        jobClear.set(threadId, key);
      })
      .finally(() => {
        jobScans.delete(threadId);
        evaluate();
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
    evaluate();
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
        evaluate();
      });
  }

  /**
   * Holds for background jobs: drop the ones whose thread moved on (a new turn, settled, deleted),
   * release the ones whose jobs all ended (the planner then sends the completed wake, with them),
   * re-scan the rest now and then, and plan a `job-running` wake once per cap length.
   */
  function maintainJobHolds(tracked, config) {
    const out = [];
    const botOf = new Map(tracked.map((t) => [t.threadId, t.bot]));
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
        scheduleAt(jobTimers, threadId, Math.min(capDue, looked + JOB_RESAMPLE_MS));
        continue;
      }
      // Due: from a fresh look, so the wake can say whether the job still does anything.
      if (!(now - looked <= JOB_CAP_FRESH_MS)) {
        resample = true;
        continue;
      }
      const bot = botOf.get(threadId) ?? jh.bot;
      const key = `${JOB_RUNNING_STATUS}:${jh.runId}#${n}`;
      if (!dryRun && !findBotConfig(config, bot)) {
        logNoConfig(bot, threadId, JOB_RUNNING_STATUS);
        record(threadId, { bot, key, status: JOB_RUNNING_STATUS, at: isoNow(), outcome: "no-config" });
        continue;
      }
      const payload = {
        ...buildNotifyPayload({ bot, shellThread: live, derived: { status: JOB_RUNNING_STATUS, key, at: new Date(capDue).toISOString() }, nowIso: isoNow() }),
        jobHoldMin: Math.round(jobHoldMs / 60_000),
        jobsHeldSec: Math.max(0, Math.round((now - Date.parse(jh.since)) / 1000)),
        capWake: n,
        ...summarizeJobs(jh.procs, now),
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

  // ---- Unwoken turns ---------------------------------------------------------------------------

  /**
   * A finished turn of an unsettled thread with no wake recorded for it: its `stalled` state once the
   * stall window has passed since it ended, else null. Held completions (delegated task, background
   * jobs) have their own ceiling and are left to it. A wake that failed to deliver counts as none.
   */
  function unwokenStall(threadId, live, bot) {
    if (!live || live.deletedAt || isShellThreadSettled(live) || live.pendingRuntimeRequest?.id || isBusy(live)) return null;
    const runId = live.latestRunId;
    // Held for background jobs: the cap covers it, and the window starts over once they end.
    if (jobHoldActive(threadId, runId)) unwokenSeen.delete(threadId);
    if (!runId || !TERMINAL_RUN_STATUSES.has(live.status) || isHeldForDelegatedTask(live) || jobHoldActive(threadId, runId)) return null;
    const rec = state.threads[threadId];
    const key = `${STALLED_STATUS}:${runId}`;
    if (rec?.key === key || ((runOfKey(rec?.key) === runId || runOfKey(rec?.covers) === runId) && rec.outcome !== "failed")) return null;
    // The bot is waiting on the thread with --wait (the window starts over when it stops), or its wait
    // already returned this turn's end: it has it.
    const has = bot ? botHasIt({ bot, threadId, key: `${live.status}:${runId}` }) : null;
    if (has === "waiting") unwokenSeen.delete(threadId);
    if (has) return null;
    if (unwokenSeen.get(threadId)?.runId !== runId) unwokenSeen.set(threadId, { runId, ms: nowMs() });
    // From when this watcher first saw it so, not from the turn's end: a turn caught up on late (a
    // restart, a slow poll) gets its usual wake first, and only one that stays held gets this one.
    const since = unwokenSeen.get(threadId).ms;
    // Older than the watcher's first start: the baseline's business, never a wake.
    if (Date.parse(live.latestRunCompletedAt ?? "") < Date.parse(state.createdAt ?? "")) return null;
    return { status: STALLED_STATUS, key, at: new Date(since + stallMs).toISOString(), idleSince: new Date(since).toISOString(), dueMs: since + stallMs };
  }

  /** @param {Set<string>} planned threads the planner sends to on this pass (no timer for them: that wake is on its way) */
  function planUnwokenStalls(tracked, config, planned) {
    const out = [];
    for (const { bot, threadId } of tracked) {
      const live = liveById.get(threadId);
      // The pause stands in for this turn's wake (its own wake is on its way).
      const stall = pauseHeld.has(threadId) ? null : unwokenStall(threadId, live, bot);
      if (!stall) {
        unwokenTimers.delete(threadId);
        continue;
      }
      if (nowMs() < stall.dueMs) {
        if (!planned.has(threadId) && !inFlight.has(threadId)) scheduleAt(unwokenTimers, threadId, stall.dueMs);
        continue;
      }
      if (inFlight.has(threadId)) continue;
      if (!dryRun && !findBotConfig(config, bot)) {
        logNoConfig(bot, threadId, STALLED_STATUS);
        record(threadId, { bot, key: stall.key, status: STALLED_STATUS, at: isoNow(), outcome: "no-config" });
        continue;
      }
      if (!unwokenLogged.has(`${threadId}|${stall.key}`)) {
        unwokenLogged.add(`${threadId}|${stall.key}`);
        log("stall-unwoken", { bot, threadId, runId: live.latestRunId, status: live.status, recorded: state.threads[threadId]?.key ?? null });
      }
      const payload = { ...buildNotifyPayload({ bot, shellThread: live, derived: stall, nowIso: isoNow() }), unwoken: true };
      out.push({ bot, threadId, key: stall.key, unwoken: true, payload });
    }
    return out;
  }

  // ---- Final wakes after a restart -------------------------------------------------------------

  /**
   * Threads whose last turn the previous watcher can't have woken for: still running now (it may end
   * under this watcher settled), or ended after the previous watcher last heard from T3. Each
   * gets one final wake for that turn's end (see planFinalWakes).
   */
  function findFinalWatch(tracked) {
    const tracking = new Set(tracked.map((t) => t.threadId));
    // Left over from a watcher that stopped before sending them.
    const out = new Set((Array.isArray(state.finalWatch) ? state.finalWatch : []).filter((id) => tracking.has(id)));
    // With a run the previous watcher was still looking up: it may have ended while no watcher ran,
    // after the thread's last recorded state went out.
    for (const id of Object.keys(state.hiddenRuns ?? {})) if (tracking.has(id)) out.add(id);
    // Or one it last saw busy that a newer run has since replaced (trackRuns queued its end).
    for (const [id, q] of hiddenEnds) if (tracking.has(id) && q.length) out.add(id);
    const created = Date.parse(state.createdAt ?? "");
    for (const { threadId } of tracked) {
      const live = liveById.get(threadId);
      if (!live || live.deletedAt) continue;
      // Running now, settled or not: it may settle before the turn ends (its PR merges), and then
      // nothing else would wake for that end.
      if (isBusy(live)) {
        out.add(threadId);
        continue;
      }
      const done = Date.parse(live.latestRunCompletedAt ?? "");
      const endedUnseen =
        TERMINAL_RUN_STATUSES.has(live.status) && Number.isFinite(prevSeenMs) && Number.isFinite(done) && done > prevSeenMs && !(done < created);
      // Unsettled too: it may settle before its usual wake goes out, which then is skipped (planFinalWakes
      // lets it go once that end is recorded).
      if (endedUnseen) out.add(threadId);
    }
    if (out.size) log("final-wake-watch", { threads: out.size, lastSeenAt: Number.isFinite(prevSeenMs) ? new Date(prevSeenMs).toISOString() : null });
    return out;
  }

  /**
   * A record that decided its turn's wake: not one whose delivery gave up (`failed`), after which the
   * final wake is still owed. A final wake that failed itself is not tried again.
   */
  const wokeFor = (rec) => Boolean(rec) && (rec.outcome !== "failed" || Boolean(rec.final));

  function planFinalWakes(tracked, config, takeovers) {
    const out = [];
    if (!finalWatch?.size) return out;
    const botOf = new Map(tracked.map((t) => [t.threadId, t.bot]));
    for (const threadId of [...finalWatch]) {
      const bot = botOf.get(threadId);
      const live = liveById.get(threadId);
      if (!bot || !live || live.deletedAt) {
        finalWatch.delete(threadId);
        continue;
      }
      if (isBusy(live)) continue;
      // A run whose end is still being looked up (planHiddenEnds sends it, as the final wake if settled):
      // the recorded state may be a later run's, already sent, which that end hasn't superseded.
      if (hiddenEnds.get(threadId)?.length) continue;
      // Ended unsettled: the usual wakes cover it, once its end is recorded. Until then it is still
      // watched: settled before that wake went out, the usual wake is skipped and this one goes instead.
      if (!isShellThreadSettled(live)) {
        const rec = state.threads[threadId];
        if (wokeFor(rec) && (runOfKey(rec.key) === live.latestRunId || runOfKey(rec.covers) === live.latestRunId)) finalWatch.delete(threadId);
        continue;
      }
      const runId = live.latestRunId;
      if (!runId || !TERMINAL_RUN_STATUSES.has(live.status)) {
        finalWatch.delete(threadId);
        continue;
      }
      const key = `${live.status}:${runId}`;
      const rec = state.threads[threadId];
      // Already sent (or decided) by this watcher or the previous one.
      if ((wokeFor(rec) && recordCovers(rec, key)) || newerRunRecorded(threadId, runId)) {
        finalWatch.delete(threadId);
        continue;
      }
      if (inFlight.has(threadId)) continue;
      const base = { bot, key, status: live.status, at: isoNow() };
      if (HELD_STATES.has(takeovers[threadId]?.state)) {
        record(threadId, { ...base, outcome: "paused" });
        finalWatch.delete(threadId);
        continue;
      }
      if (!dryRun && !findBotConfig(config, bot)) {
        logNoConfig(bot, threadId, live.status);
        record(threadId, { ...base, outcome: "no-config" });
        finalWatch.delete(threadId);
        continue;
      }
      const derived = { status: live.status, key, at: live.latestRunCompletedAt ?? null };
      out.push({ bot, threadId, key, final: true, payload: { ...buildNotifyPayload({ bot, shellThread: live, derived, nowIso: isoNow() }), final: true } });
    }
    return out;
  }

  const isoNow = () => new Date(nowMs()).toISOString();
  /** The run end a wake status stands for: a `limit` wake is a `failed` run. */
  const runEndStatus = (status) => (status === LIMIT_STATUS ? "failed" : status);
  /** T3 run ids end in ":ordinal:<n>"; others sort as found. */
  const ordinalOf = (runId) => {
    const m = /(\d+)$/.exec(String(runId));
    return m ? Number(m[1]) : 0;
  };

  const RUN_KEYED = new Set([...TERMINAL_RUN_STATUSES, STALLED_STATUS, "idle-unsettled", PAUSED_STATUS]);
  /** The recorded state is about a later run than `runId` (questions and approvals carry no run). */
  function newerRunRecorded(threadId, runId) {
    const key = state.threads[threadId]?.key;
    const sep = key ? key.indexOf(":") : -1;
    if (sep < 0 || !RUN_KEYED.has(key.slice(0, sep))) return false;
    return ordinalOf(key.slice(sep + 1)) > ordinalOf(runId);
  }

  /**
   * The key of a later run's end that a completion of hidden run `h` stands for: that run ended (cancelled,
   * say) without ever starting, so it produced no finished turn. Either it is recorded already (marked
   * `unstarted` when recorded, or still the thread's latest run with no start), or it is the thread's
   * latest state now, whenever it ended (before or after `h`: it never started, so it supersedes
   * nothing). The newest of these (a recorded cancel of run 10 and a live one of run 11 after it: 11,
   * whose wake would otherwise follow the completion). Else null.
   */
  function unstartedEndAfter(h, rec, live) {
    const laterRun = (runId) => Boolean(runId) && ordinalOf(runId) > ordinalOf(h.runId);
    const recRun = runOfKey(rec?.key);
    const recorded =
      laterRun(recRun) &&
      runEndStatus(rec.status) !== "completed" &&
      TERMINAL_RUN_STATUSES.has(runEndStatus(rec.status)) &&
      (rec.unstarted || (live.latestRunId === recRun && !live.latestRunStartedAt))
        ? rec.key
        : null;
    const current =
      laterRun(live.latestRunId) && !live.latestRunStartedAt && live.status !== "completed" && TERMINAL_RUN_STATUSES.has(live.status)
        ? `${live.status}:${live.latestRunId}`
        : null;
    if (recorded && current) return ordinalOf(runOfKey(current)) > ordinalOf(recRun) ? current : recorded;
    return current ?? recorded;
  }

  /** Send items for runs that ended unseen; looks their end up first. Holds newer states meanwhile. */
  function planHiddenEnds(tracked, config, takeovers) {
    const out = [];
    const botOf = new Map(tracked.map((t) => [t.threadId, t.bot]));
    for (const [threadId, q] of [...hiddenEnds]) {
      const bot = botOf.get(threadId);
      const live = liveById.get(threadId);
      // Settled, but still owed a final wake after a restart: a run that ended while no watcher ran
      // may be the thread's last finished turn, so its end goes out as that final wake.
      const final = Boolean(live) && isShellThreadSettled(live) && Boolean(finalWatch?.has(threadId));
      if (!bot || !live || live.deletedAt || (isShellThreadSettled(live) && !final)) {
        hiddenEnds.delete(threadId);
        continue;
      }
      for (;;) {
        while (q.length && (q[0].done || (q[0].key && state.threads[threadId]?.key === q[0].key))) q.shift(); // recorded
        const h = q[0];
        if (!h) break;
        if (live.activeRunId === h.runId) break; // still running ahead of the queued one
        if (h.waiting && h.seenActive && !h.activeNow && h.notBefore === 0) h.waiting = false;
        if (!h.status) {
          if (!h.fetching && nowMs() >= h.notBefore) lookUpRunEnd(threadId, h);
          break;
        }
        const rec = state.threads[threadId];
        // A completion next to a later run that ended without ever starting (a queued follow-up cancelled
        // while this one ran): that run produced no finished turn, so this end is never old news next to
        // it, and is recorded over it, standing for it (`covers`), so the thread's state is the completion.
        const covers = h.status === "completed" ? unstartedEndAfter(h, rec, live) : null;
        const wakeStatus = h.limit ? LIMIT_STATUS : h.status;
        const base = { bot, key: h.key, status: wakeStatus, at: isoNow(), ...(covers ? { covers } : {}) };
        // A later-numbered run's state is already recorded. If this run ended before that state went out
        // (e.g. its stall went out while the projection still showed this run going), it is old news:
        // dropped. If it ended after (a long run that kept going while follow-ups queued behind it were
        // cancelled, then finished), it is news: sent, but without recording it over that state, which
        // would make the planner send the later state again.
        const keep = !covers && newerRunRecorded(threadId, h.runId);
        if (keep && !(Date.parse(h.at ?? "") > Date.parse(rec?.sentAt ?? rec?.at ?? ""))) {
          log("hidden-end-superseded", { bot, threadId, runId: h.runId, status: h.status, recorded: rec?.key ?? null });
          q.shift();
          continue;
        }
        // Decided without sending (or kept apart from the later record), then on to the next run.
        const settle = (entry) => {
          if (keep) h.done = true;
          else record(threadId, entry);
        };
        if (Date.parse(h.at ?? "") < Date.parse(state.createdAt ?? "")) {
          settle({ ...base, outcome: "baseline" });
        } else if (h.status === "completed" && (heldSeen.get(threadId)?.has(h.key) || hasDelegatedTaskPending(live))) {
          // A delegated task is out: its result starts another run, whose end is the wake.
          log("hold-delegated-task", { bot, threadId, runId: h.runId });
          settle({ ...base, outcome: "delegated-pending" });
        } else if (HELD_STATES.has(takeovers[threadId]?.state)) {
          settle({ ...base, outcome: "paused" });
        } else if (pauses.coversHiddenEnd(threadId, h.runId, h.status)) {
          // The thread was asked to wrap up for low usage: the pause wake stands for this turn's end.
          settle({ ...base, outcome: "pause-pending" });
        } else if (!dryRun && !findBotConfig(config, bot)) {
          logNoConfig(bot, threadId, h.status);
          settle({ ...base, outcome: "no-config" });
        } else {
          out.push({
            bot,
            threadId,
            key: h.key,
            ...(keep ? { hidden: h } : {}),
            ...(covers ? { covers } : {}),
            ...(final ? { final: true } : {}),
            payload: {
              bot,
              threadId,
              title: live.title ?? null,
              projectId: live.projectId ?? null,
              status: wakeStatus,
              reason: wakeReason(wakeStatus),
              at: h.at ?? isoNow(),
              // A later run is the thread's latest, so T3 arms nothing for this one: it resumes only if already armed.
              ...(h.limit ? { resetAt: h.limit.resetAt, autoResume: h.limit.autoResume, resumeAt: h.limit.autoResume ? h.limit.resetAt : null } : {}),
              ...(final ? { final: true } : {}),
            },
          });
          break;
        }
      }
      if (!q.length) hiddenEnds.delete(threadId);
    }
    return out;
  }

  function lookUpRunEnd(threadId, h) {
    const drop = (reason) => {
      log("run-end-unknown", { threadId, runId: h.runId, reason });
      const q = hiddenEnds.get(threadId) ?? [];
      const i = q.indexOf(h);
      if (i >= 0) q.splice(i, 1);
      if (!q.length) hiddenEnds.delete(threadId);
      Promise.resolve().then(() => evaluate());
    };
    if (typeof deps.fetchProjection !== "function") return drop("no-projection");
    h.fetching = true;
    Promise.resolve()
      .then(() => deps.fetchProjection(threadId))
      .then((projection) => {
        h.fetching = false;
        const run = (projection?.runs ?? []).find((r) => r?.id === h.runId);
        if (!run) return drop("not-found");
        if (!TERMINAL_RUN_STATUSES.has(run.status)) {
          // Not ended yet (still queued behind another run), or the projection lags the shell.
          // Keep it and look again; newer states aren't held for it meanwhile.
          const soon = h.seenActive && !h.activeNow && h.lag < 5;
          h.lag++;
          h.waiting = true;
          const wait = soon ? USER_RECHECK_MS : HIDDEN_RUN_RECHECK_MS;
          h.notBefore = nowMs() + wait;
          deps.later?.(wait, () => evaluate());
          return evaluate();
        }
        h.waiting = false;
        h.status = run.status;
        h.key = `${run.status}:${h.runId}`;
        h.at = run.completedAt ?? null;
        // Stopped on the usage limit: wakes as `limit`, as it would as the latest run (still keyed `failed`).
        h.limit = run.status === "failed" ? runLimitStop(projection, h.runId) : null;
        return evaluate();
      })
      .catch((e) => {
        h.fetching = false;
        h.attempts++;
        log("run-end-lookup-failed", { threadId, runId: h.runId, error: e?.message ?? String(e) });
        if (h.attempts >= MAX_DELIVERY_ROUNDS) return drop("lookup-failed");
        h.notBefore = nowMs() + USER_RECHECK_MS;
        deps.later?.(USER_RECHECK_MS, () => evaluate());
      });
  }

  /**
   * The thread's bot is mid `--wait` on it ("waiting"), or its wait already returned this state
   * ("seen"). Otherwise null.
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

  function recheckAfterWait(threadId) {
    if (waitRecheck.has(threadId)) return;
    waitRecheck.add(threadId);
    deps.later?.(BOT_WAIT_RECHECK_MS, () => {
      waitRecheck.delete(threadId);
      evaluate();
    });
  }

  /** Wakes delivered but not `read` since and now due again (see RESEND_*). */
  function planResends(tracked, takeovers) {
    const out = [];
    for (const { bot, threadId } of tracked) {
      const rec = state.threads[threadId];
      if (!rec?.payload || (rec.outcome !== "notified" && rec.outcome !== "dry-run")) continue;
      const resends = rec.resends ?? 0;
      if (resends >= MAX_RESENDS || inFlight.has(threadId)) continue;
      // Planned once the change to the resume under way is done (its end evaluates again).
      if (limitChangeHolds(threadId, rec.key, rec.payload.status)) continue;
      const sentAt = Date.parse(rec.sentAt ?? rec.at ?? "");
      if (!Number.isFinite(sentAt) || nowMs() < sentAt + RESEND_FIRST_MS + resends * RESEND_EVERY_MS) continue;
      if (!resendStillWanted(bot, threadId, rec, takeovers)) continue;
      out.push({ bot, threadId, rec, n: resends + 1 });
    }
    return out;
  }

  /** The thread is still in the wake's state, unsettled, not paused, and the bot hasn't read it since. */
  function resendStillWanted(bot, threadId, rec, takeovers) {
    const cur = state.threads[threadId];
    if (cur?.key !== rec.key || cur.at !== rec.at) return false;
    const live = liveById.get(threadId);
    if (!live || live.deletedAt || isShellThreadSettled(live)) return false;
    if (HELD_STATES.has(takeovers[threadId]?.state) || userChecks.has(threadId) || userCheckRetry.has(threadId)) return false;
    // Moved on (the bot followed up, or a newer state was sent): nothing left to re-send. A pause wake
    // stands for the state it was recorded over (the compaction's end).
    const now = derive(live)?.key;
    if (now !== rec.key && !(rec.status === PAUSED_STATUS && rec.covers && now === rec.covers)) return false;
    let readAt = null;
    try {
      readAt = deps.lastReadAt?.(bot, threadId) ?? null;
    } catch {
      readAt = null;
    }
    // From when the wake's POST started: a bot that reads while the webhook call is still open has it.
    return !(Date.parse(readAt ?? "") >= Date.parse(rec.sentAt ?? rec.at ?? ""));
  }

  function resend({ bot, threadId, rec, n }) {
    const payload = withLimitResume(threadId, rec.key, { ...rec.payload, resend: n });
    const done = (outcome) => {
      // Only onto the same wake: a newer state recorded meanwhile starts its own count.
      const cur = state.threads[threadId];
      if (cur?.key !== rec.key || cur.at !== rec.at) return;
      record(threadId, { ...cur, resends: n, resentAt: isoNow(), lastResend: outcome });
    };
    if (dryRun) {
      log("notify-dry-run", { payload });
      done("dry-run");
      return Promise.resolve();
    }
    const entry = findBotConfig(readConfig(), bot);
    if (!entry) return Promise.resolve();
    // The bot's config names a connector that can't deliver (e.g. an unknown type): said once, then no
    // more re-sends of this wake, as for a first delivery it rejected.
    if (entry.error) {
      const takeovers = takeoverOn ? deps.readTakeovers().threads : {};
      if (resendStillWanted(bot, threadId, rec, takeovers)) {
        log("notify-failed", { bot, threadId, status: payload.status, resend: n, http: null, attempts: 0, error: entry.error, permanent: true });
        record(threadId, { ...state.threads[threadId], resends: MAX_RESENDS, resentAt: isoNow(), lastResend: "rejected" });
      }
      return Promise.resolve();
    }
    inFlight.add(threadId);
    return usageFor(threadId)
      // Again just before the POST: read, settled or paused since it was planned.
      .then((usage) => {
        const takeovers = takeoverOn ? deps.readTakeovers().threads : {};
        // A change to the resume under way: the re-send waits for it (planned again once it is done).
        if (limitChangeHolds(threadId, rec.key, payload.status)) return null;
        return resendStillWanted(bot, threadId, rec, takeovers) && canSend() ? post(entry, withUsage(withLimitResume(threadId, rec.key, payload), usage)) : null;
      })
      .catch((e) => ({ ok: false, attempts: 0, error: e?.message ?? String(e) }))
      .then((res) => {
        if (res === null) return;
        log(res.ok ? "notified" : "notify-failed", {
          bot,
          threadId,
          status: payload.status,
          resend: n,
          http: res.status ?? null,
          attempts: res.attempts,
          ...(res.ok ? {} : { error: res.error, permanent: Boolean(res.permanent) }),
        });
        if (res.ok) stats.notified++;
        // Counted either way, so a webhook that keeps failing can't make this unbounded.
        done(res.ok ? "notified" : "failed");
      })
      .finally(() => inFlight.delete(threadId))
      .then(() => afterFlight(threadId, rec.key));
  }

  const newer = (a, b) => {
    const x = Date.parse(a ?? "");
    if (!Number.isFinite(x)) return false;
    const y = Date.parse(b ?? "");
    return !Number.isFinite(y) || x > y;
  };

  /**
   * Classify new user messages, apply handbacks, and (re)send pending stepped-in wakes.
   * @returns {Record<string, object>} takeover entries by threadId
   */
  function scanUserMessages(tracked, config) {
    let threads = deps.readTakeovers().threads;
    let dirty = false;
    for (const { bot, threadId } of tracked) {
      const live = liveById.get(threadId);
      if (!live || live.deletedAt) continue;
      const latest = live.latestUserMessageAt ?? "";
      const entry = threads[threadId];
      if (entry?.state === "handed-back") {
        handBack(bot, threadId, live, entry);
        continue;
      }
      const seen = state.userSeen[threadId];
      // First sight (incl. the launch prompt), settled, already held, or a bot whose grokbot-dispatcher doesn't
      // record what it sends (no sent log: its messages can't be told from the user's): just move the mark.
      const canTell = deps.hasSentLog ? deps.hasSentLog(bot) : true;
      if (seen === undefined || isShellThreadSettled(live) || HELD_STATES.has(entry?.state) || !canTell) {
        userCheckRetry.delete(threadId);
        if (seen !== latest) {
          state.userSeen[threadId] = latest;
          dirty = true;
        }
      } else if (newer(latest, seen)) {
        const retry = userCheckRetry.get(threadId);
        if (!retry || nowMs() >= retry.notBefore) startUserCheck(bot, threadId, seen, latest);
      } else {
        userCheckRetry.delete(threadId);
      }
    }
    if (dirty) schedulePersist();
    threads = deps.readTakeovers().threads;
    for (const { bot, threadId } of tracked) {
      const entry = threads[threadId];
      const live = liveById.get(threadId);
      const waitUntil = Date.parse(entry?.retryAfter ?? "");
      if (
        entry?.state === "paused" &&
        entry.notified === false &&
        !(waitUntil > nowMs()) &&
        live &&
        !isShellThreadSettled(live)
      ) {
        deliverSteppedIn(bot, threadId, entry, live, config);
      }
    }
    return threads;
  }

  /** Look again later (the projection was behind the shell, or could not be read); bounded. */
  function retryUserCheck(bot, threadId, latest, reason) {
    const attempts = (userCheckRetry.get(threadId)?.attempts ?? 0) + 1;
    if (attempts >= MAX_DELIVERY_ROUNDS) {
      // Don't hold the thread's notifications forever.
      userCheckRetry.delete(threadId);
      state.userSeen[threadId] = latest;
      log("user-check-gave-up", { bot, threadId, reason, attempts });
      return;
    }
    userCheckRetry.set(threadId, { attempts, notBefore: nowMs() + USER_RECHECK_MS });
    deps.later?.(USER_RECHECK_MS, () => evaluate());
  }

  function startUserCheck(bot, threadId, seen, latest) {
    if (userChecks.has(threadId)) return;
    userChecks.add(threadId);
    const gen = handbackGen.get(threadId) ?? 0;
    Promise.resolve()
      .then(() => deps.fetchProjection(threadId))
      .then((projection) => {
        // Handed back while this ran: the handback's baseline wins over anything seen before it.
        if ((handbackGen.get(threadId) ?? 0) !== gen) return;
        const result = classifyNewUserMessages(projection, seen || null, deps.readSent(threadId));
        if (result.steppedIn) {
          const { messageId, at } = result.steppedIn;
          deps.updateTakeover(threadId, (prev) =>
            HELD_STATES.has(prev?.state)
              ? prev
              : { bot, state: "paused", since: at, messageId, at: new Date().toISOString(), notified: false },
          );
          queued.delete(threadId);
          userCheckRetry.delete(threadId);
          log("user-stepped-in", { bot, threadId, at });
          state.userSeen[threadId] = latest;
        } else {
          // Only as far as the messages actually seen: one the shell already reports but the
          // projection doesn't show yet is classified on the next look, not skipped.
          const reached = newer(result.seenUpTo, seen) ? result.seenUpTo : seen;
          state.userSeen[threadId] = reached;
          if (newer(latest, reached)) retryUserCheck(bot, threadId, latest, "projection-behind");
          else userCheckRetry.delete(threadId);
        }
        schedulePersist();
      })
      .catch((e) => {
        log("user-check-failed", { bot, threadId, error: e?.message ?? String(e) });
        if ((handbackGen.get(threadId) ?? 0) !== gen) return;
        retryUserCheck(bot, threadId, latest, "fetch-failed");
        schedulePersist();
      })
      .finally(() => {
        userChecks.delete(threadId);
        evaluate();
      });
  }

  /**
   * Resume from the thread's state at handback: record it as already seen, replay nothing. A state
   * reached after the handback is new and is left for the planner to send.
   */
  function handBack(bot, threadId, live, entry) {
    handbackGen.set(threadId, (handbackGen.get(threadId) ?? 0) + 1);
    userCheckRetry.delete(threadId);
    hiddenEnds.delete(threadId); // ended during the pause: absorbed like everything else
    const handedAt = Date.parse(entry?.at ?? "");
    // Even a completed run held for a delegated task: the handback absorbs it (and so its `stalled`,
    // see isCoveredBy). A follow-up queued behind a task has no such state; a stall already due is absorbed.
    const derived = deriveNotifyState(live, nowMs(), { ignoreDelegatedHold: true }) ?? derive(live);
    const afterHandback = Boolean(derived) && Number.isFinite(handedAt) && Date.parse(derived.at ?? "") > handedAt;
    if (derived && !afterHandback) {
      state.threads[threadId] = { bot, key: derived.key, status: derived.status, at: new Date().toISOString(), outcome: "handed-back" };
    }
    // Messages up to the handback belong to the pause; later ones are classified as usual.
    const latest = live.latestUserMessageAt ?? "";
    state.userSeen[threadId] = Number.isFinite(handedAt) && newer(latest, entry.at) ? entry.at : latest;
    queued.delete(threadId);
    deps.updateTakeover(threadId, (prev) => (prev?.state === "handed-back" ? null : prev));
    // With takeover.json: the messages the handback absorbed must not be classified again after a restart.
    persistNow();
    log("handed-back", { bot, threadId, status: derived?.status ?? null, ...(afterHandback ? { sendsNext: derived.status } : {}) });
  }

  function deliverSteppedIn(bot, threadId, entry, live, config) {
    if (steppedInFlight.has(threadId)) return;
    const mark = (patch) =>
      deps.updateTakeover(threadId, (prev) =>
        prev?.messageId === entry.messageId && prev.state === "paused" ? { ...prev, ...patch } : prev,
      );
    const name = notifyUserName(config);
    const payload = {
      bot,
      threadId,
      title: live.title ?? null,
      projectId: live.projectId ?? null,
      status: STEPPED_IN_STATUS,
      reason: STEPPED_IN_STATUS,
      at: entry.since ?? entry.at,
      user: name,
      text: `${name} stepped in`,
    };
    if (dryRun) {
      log("notify-dry-run", { payload });
      mark({ notified: true });
      stats.notified++;
      return;
    }
    const target = findBotConfig(config, bot);
    if (!target) {
      logNoConfig(bot, threadId, STEPPED_IN_STATUS);
      mark({ notified: "no-config" });
      return;
    }
    if (!canSend()) return;
    steppedInFlight.add(threadId);
    usageFor(threadId)
      .then((usage) => {
        // Again just before the POST: settled, handed back or already sent since this was scheduled.
        const current = liveById.get(threadId);
        if (current && isShellThreadSettled(current)) {
          log("skip-settled", { bot, threadId, status: STEPPED_IN_STATUS });
          return null;
        }
        const now = deps.readTakeovers().threads[threadId];
        if (now?.state !== "paused" || now.messageId !== entry.messageId || now.notified !== false) return null;
        // This watcher may have lost its lock while usage was read.
        return canSend() ? post(target, withUsage(payload, usage)) : null;
      })
      .catch((e) => ({ ok: false, attempts: 0, error: e?.message ?? String(e) }))
      .then((res) => {
        if (res === null) return;
        log(res.ok ? "notified" : "notify-failed", {
          bot,
          threadId,
          status: STEPPED_IN_STATUS,
          http: res.status ?? null,
          attempts: res.attempts,
          ...(res.ok ? {} : { error: res.error, permanent: Boolean(res.permanent) }),
        });
        if (res.ok || res.permanent) {
          steppedInRounds.delete(threadId);
          mark({ notified: res.ok ? true : rejectedOutcome(res), retryAfter: undefined });
          if (res.ok) stats.notified++;
          return;
        }
        const rounds = (steppedInRounds.get(threadId) ?? 0) + 1;
        if (rounds >= MAX_DELIVERY_ROUNDS) {
          // Unlike a state notify, never give up: the thread stays paused, so the bot must learn
          // why. Back off and keep trying (also after a restart).
          steppedInRounds.delete(threadId);
          const retryAfter = new Date(nowMs() + STEPPED_IN_BACKOFF_MS).toISOString();
          log("notify-backoff", { bot, threadId, status: STEPPED_IN_STATUS, rounds, retryAfter });
          mark({ retryAfter });
          deps.later?.(STEPPED_IN_BACKOFF_MS, () => evaluate());
        } else {
          steppedInRounds.set(threadId, rounds); // the next evaluate retries
        }
      })
      .finally(() => steppedInFlight.delete(threadId));
  }

  function deliver(item) {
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
    const gen = handbackGen.get(item.threadId) ?? 0;
    // A run's end kept apart from a later run's record (see planHiddenEnds): marked done, never recorded over it.
    const recordItem = (entry) => {
      if (item.hidden) item.hidden.done = true;
      else record(item.threadId, entry, item.unstarted);
    };
    const recordUnlessHandedBack = (entry) => {
      if ((handbackGen.get(item.threadId) ?? 0) !== gen) {
        log("record-skipped-handed-back", { bot: item.bot, threadId: item.threadId, status: item.payload.status });
        return;
      }
      recordItem(entry);
    };
    // Checked at send time too: a state queued behind another delivery may belong to a thread
    // that was settled meanwhile.
    const settledNow = () => {
      const current = liveById.get(item.threadId);
      // A final wake is for a settled thread (see planFinalWakes).
      if (current && isShellThreadSettled(current) && !item.final) {
        log("skip-settled", { bot: item.bot, threadId: item.threadId, status: item.payload.status });
        return true;
      }
      // This completion was seen held for a delegated task after it was planned. Still held: wait
      // (left unrecorded, planned again once the task ends with the thread still completed). The
      // thread moved on (the task's result started the next run): it is never sent.
      if (!item.final && heldSeen.get(item.threadId)?.has(item.key) && current) {
        if (item.key === `completed:${current.latestRunId}` && current.status === "completed") {
          if (hasDelegatedTaskPending(current)) {
            log("hold-delegated-task", { bot: item.bot, threadId: item.threadId, status: item.payload.status });
            return true;
          }
        } else {
          log("hold-delegated-task", { bot: item.bot, threadId: item.threadId, status: item.payload.status, dropped: true });
          recordItem({ ...base, at: isoNow(), outcome: "delegated-pending" });
          return true;
        }
      }
      // A stall that no longer holds (the task's result started the next run, the task ended, or new
      // activity restarted the window): not sent. Left unrecorded, so a later stall of the same run
      // still goes out.
      if (
        item.payload.status === STALLED_STATUS &&
        current &&
        derive(current)?.key !== item.key &&
        !(item.unwoken && unwokenStall(item.threadId, current, item.bot)?.key === item.key)
      ) {
        log("skip-stalled-moved-on", { bot: item.bot, threadId: item.threadId, status: current.status });
        return true;
      }
      // A turn the low-usage pause took over: its pause wake goes out instead (left unrecorded).
      if (pauseHeld.has(item.threadId) && item.payload.status !== PAUSED_STATUS && TERMINAL_RUN_STATUSES.has(runEndStatus(item.payload.status))) {
        log("skip-pause-pending", { bot: item.bot, threadId: item.threadId, status: item.payload.status });
        return true;
      }
      // The jobs ended (or the thread moved on) since this job-running wake was planned.
      if (item.payload.status === JOB_RUNNING_STATUS && !jobHoldActive(item.threadId, item.runId)) {
        log("skip-jobs-ended", { bot: item.bot, threadId: item.threadId, status: item.payload.status });
        return true;
      }
      // Same for a user who stepped in meanwhile: recorded as seen, so handback won't replay it.
      if (takeoverOn && HELD_STATES.has(deps.readTakeovers().threads[item.threadId]?.state)) {
        log("skip-paused", { bot: item.bot, threadId: item.threadId, status: item.payload.status });
        recordItem({ ...base, at: new Date().toISOString(), outcome: "paused" });
        return true;
      }
      // A new user message is still being classified: decide nothing yet (left unrecorded, so it
      // is planned again once the check ends, then sent or held).
      if (takeoverOn && (userChecks.has(item.threadId) || userCheckRetry.has(item.threadId))) {
        log("skip-checking", { bot: item.bot, threadId: item.threadId, status: item.payload.status });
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
      if (heldForJobs(item, current)) return true;
      // An earlier run's end, the thread has moved on, and jobs it started still run: the newer run's
      // end is the wake (held for those jobs), so this one is recorded, not sent.
      const earlier = earlierRunJobCheck(item, current);
      if (earlier === "wait") return true;
      if (earlier === "drop") {
        log("hold-background-jobs", { bot: item.bot, threadId: item.threadId, status: item.payload.status, dropped: true });
        recordItem({ ...base, at: isoNow(), outcome: "jobs-pending" });
        return true;
      }
      return false;
    };
    if (settledNow()) return Promise.resolve();
    if (dryRun) {
      log("notify-dry-run", { payload: item.payload });
      const now = isoNow();
      recordItem({ ...base, at: now, outcome: "dry-run", payload: item.payload, sentAt: now });
      stats.notified++;
      return Promise.resolve();
    }
    inFlight.add(item.threadId);
    const flightKey = `${item.threadId}|${item.key}`;
    let postStartedAt = null;
    let sentPayload = item.payload;
    const entry = findBotConfig(readConfig(), item.bot);
    return usageFor(item.threadId)
      // Again just before the POST: the rest of a stream chunk (e.g. completion, then settle) is
      // applied between deliver() and this step, and more can happen while usage and the result are read.
      .then((usage) => {
        // Handed back, or this run's state recorded (e.g. by a handback), while usage or the result was
        // read. An unwoken stall is about a turn whose record (if any) did not wake the bot: still wanted?
        const absorbed = () => {
          const gone = item.unwoken
            ? unwokenStall(item.threadId, liveById.get(item.threadId), item.bot)?.key !== item.key
            : wokeFor(state.threads[item.threadId]) && recordCovers(state.threads[item.threadId], item.key);
          if ((handbackGen.get(item.threadId) ?? 0) === gen && !gone) return false;
          log("skip-absorbed", { bot: item.bot, threadId: item.threadId, status: item.payload.status });
          return true;
        };
        const send = (payload) => {
          // This watcher may have lost its lock while reading.
          if (settledNow() || absorbed() || !canSend()) return null;
          // A change to the resume started while usage was read: left unrecorded, planned again once it is done.
          if (limitChangeHolds(item.threadId, item.key, payload.status)) return null;
          // As of now: the resume may have been turned on or off while usage and the result were read.
          payload = withLimitResume(item.threadId, item.key, payload);
          // Recorded without `usage`: a re-send reads it fresh.
          sentPayload = payload;
          postStartedAt = isoNow();
          return post(entry, withUsage(payload, usage));
        };
        if (settledNow()) return null;
        const withJobsItem = { ...item, payload: withJobs(item) };
        if (item.payload.status === APPROVAL_STATUS) {
          const approval = withApproval(withJobsItem);
          return approval instanceof Promise ? approval.then(send) : send(approval);
        }
        if (!wantsResult(item.payload.status)) return send(withJobsItem.payload);
        return withResult(withJobsItem).then(send);
      })
      .catch((e) => ({ ok: false, attempts: 0, error: e?.message ?? String(e) }))
      .then((res) => {
        if (res === null) return;
        log(res.ok ? "notified" : "notify-failed", {
          bot: item.bot,
          threadId: item.threadId,
          status: item.payload.status,
          ...(item.final ? { final: true } : {}),
          http: res.status ?? null,
          attempts: res.attempts,
          ...(res.ok ? {} : { error: res.error, permanent: Boolean(res.permanent) }),
        });
        if (res.ok || res.permanent) {
          failedRounds.delete(flightKey);
          recordUnlessHandedBack({
            ...base,
            at: isoNow(),
            outcome: res.ok ? "notified" : rejectedOutcome(res),
            ...(res.ok ? { payload: sentPayload, sentAt: postStartedAt } : {}),
          });
          if (res.ok) stats.notified++;
          return;
        }
        const rounds = (failedRounds.get(flightKey) ?? 0) + 1;
        if (rounds >= MAX_DELIVERY_ROUNDS) {
          failedRounds.delete(flightKey);
          log("notify-gave-up", { bot: item.bot, threadId: item.threadId, status: item.payload.status, rounds });
          recordUnlessHandedBack({ ...base, at: new Date().toISOString(), outcome: "failed" });
        } else {
          // Left unrecorded: the next poll retries.
          failedRounds.set(flightKey, rounds);
        }
      })
      .finally(() => {
        inFlight.delete(item.threadId);
      })
      .then(() => afterFlight(item.threadId, item.key));
  }

  /**
   * The payload with its `result` block, for a completed, stalled or error wake. Never fails: if the
   * projection can't be read the block has only what the shell knows (`partial: true`).
   */
  function withResult(item) {
    const status = item.payload.status;
    if (!wantsResult(status) || item.payload.result) return Promise.resolve(item.payload);
    const sep = item.key.indexOf(":");
    const runId = item.runId ?? (sep >= 0 ? item.key.slice(sep + 1) : null);
    const live = liveById.get(item.threadId) ?? {};
    const fetch = deps.fetchResultProjection ?? deps.fetchProjection;
    const attempt = (fn) =>
      Promise.resolve()
        .then(fn)
        .catch((e) => {
          log("result-lookup-failed", { bot: item.bot, threadId: item.threadId, error: e?.message ?? String(e) });
          return null;
        });
    return Promise.all([
      typeof fetch === "function" ? attempt(() => resultProjection(fetch, item.threadId)) : null,
      typeof deps.headCommit === "function" ? attempt(() => deps.headCommit({ worktreePath: live.worktreePath, branch: live.branch })) : null,
    ])
      .then(([projection, commit]) => ({ ...item.payload, result: buildWakeResult({ status, shellThread: live, projection, runId, commit }) }))
      .catch((e) => {
        log("result-failed", { bot: item.bot, threadId: item.threadId, error: e?.message ?? String(e) });
        return item.payload;
      });
  }

  /**
   * An approval wake with what is being approved and a coarse risk hint (lib/risk-hint.js), from the
   * projection (same bounded lookup as a result block). Never fails: without the projection the block
   * has the request kind and a hint from it alone (`partial: true`).
   */
  function withApproval(item) {
    if (item.payload.approval) return item.payload;
    const requestId = item.key.slice(item.key.indexOf(":") + 1);
    const live = liveById.get(item.threadId) ?? {};
    const kind = live.pendingRuntimeRequest?.id === requestId ? live.pendingRuntimeRequest.kind : null;
    const fetch = deps.fetchResultProjection ?? deps.fetchProjection;
    // No projection to read: the block from the kind alone, without waiting.
    if (typeof fetch !== "function") return { ...item.payload, approval: approvalBlock({ projection: null, requestId, kind }) };
    return Promise.resolve()
      .then(() => resultProjection(fetch, item.threadId))
      .catch((e) => {
        log("approval-lookup-failed", { bot: item.bot, threadId: item.threadId, error: e?.message ?? String(e) });
        return null;
      })
      .then((projection) => ({ ...item.payload, approval: approvalBlock({ projection, requestId, kind }) }))
      .catch((e) => {
        log("approval-failed", { bot: item.bot, threadId: item.threadId, error: e?.message ?? String(e) });
        return item.payload;
      });
  }

  /** Pause wakes (lib/usage-pause.js) not yet in flight; one for a bot without a webhook is recorded. */
  function planPauseWakes(items, config) {
    const out = [];
    for (const item of items) {
      if (inFlight.has(item.threadId)) continue;
      if (!dryRun && !findBotConfig(config, item.bot)) {
        logNoConfig(item.bot, item.threadId, PAUSED_STATUS);
        record(item.threadId, { bot: item.bot, key: item.key, status: PAUSED_STATUS, at: isoNow(), outcome: "no-config", ...(item.covers ? { covers: item.covers } : {}) });
        continue;
      }
      out.push(item);
    }
    return out;
  }

  /** After a delivery or re-send: send what was reached meanwhile, or catch up if the thread moved on. */
  function afterFlight(threadId, doneKey) {
    const next = queued.get(threadId);
    queued.delete(threadId);
    if (next && next.key !== doneKey && state.threads[threadId]?.key !== next.key) {
      // Reached while this delivery ran: send it even if the thread has moved on since.
      if (!canSend()) {
        log("send-skipped-not-owner", { count: 1 });
        return;
      }
      return deliver(next);
    }
    const live = liveById.get(threadId);
    const derived = live ? derive(live) : null;
    if ((derived && state.threads[threadId]?.key !== derived.key && derived.key !== doneKey) || hiddenEnds.get(threadId)?.length) {
      return evaluate();
    }
  }

  return {
    applyHttpSnapshot,
    applyStreamValues,
    evaluate,
    flushPersist,
    stats,
    liveById,
    get haveSnapshot() {
      return haveSnapshot;
    },
  };
}
