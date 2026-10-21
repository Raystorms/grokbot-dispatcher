import { findBotConfig, notifyUserName } from "./notify-config.js";
import {
  deriveNotifyState,
  hasDelegatedTaskPending,
  isCoveredBy,
  isHeldForDelegatedTask,
  isShellThreadSettled,
  STALLED_STATUS,
  stallSinceMs,
  planNotifications,
  resolveStallMs,
  TERMINAL_RUN_STATUSES,
  wakeReason,
} from "./notify-state.js";
import { classifyNewUserMessages, HELD_STATES, STEPPED_IN_STATUS } from "./takeover.js";
import { buildWakeResult, wantsResult } from "./wake-result.js";

/** Longest setTimeout delay (32-bit milliseconds); a stall window is far below it. */
const MAX_TIMER_MS = 2_000_000_000;

/** Delivery rounds (each = postNotify's own short retries) before a state is given up on. */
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
 * - A completed, stalled or error wake carries a `result` block (lib/wake-result.js), built just
 *   before the POST from the thread projection and `headCommit`; a wake never waits on it failing.
 *
 * @param {object} deps
 * @param {{ createdAt?: string, threads: Record<string, object> }} deps.state persisted notify state (mutated)
 * @param {boolean} deps.baseline state file is new: record current states without sending
 * @param {() => void} deps.persist
 * @param {() => { bot: string, threadId: string }[]} deps.readTracked
 * @param {() => object} deps.readConfig
 * @param {(entry: object, payload: object) => Promise<object>} deps.post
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
 * @param {(bot: string) => boolean} [deps.hasSentLog] false: the bot's t3bot records nothing it sends
 * @param {(ms: number, fn: () => void) => void} [deps.later] schedule a re-check (the process passes setTimeout)
 * @param {() => number} [deps.now]
 * @param {number} [deps.stallMs] fixed stall window; otherwise resolveStallMs(deps.env, notify config)
 * @param {Record<string, string | undefined>} [deps.env] for T3BOT_STALL_MINUTES
 * @param {(threadId: string) => Promise<object>} [deps.fetchResultProjection] projection for a wake's
 *   result block (defaults to fetchProjection)
 * @param {(where: { worktreePath?: string, branch?: string }) => Promise<string | null>} [deps.headCommit]
 */
export function createWatcherCore(deps) {
  const { state, persist, readTracked, readConfig, post, log } = deps;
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
        persist();
      }
      taskActivity.set(thread.id, { runId: thread.latestRunId, sig, atMs: undefined, seenMs });
    }
    else if (prev.sig !== sig) taskActivity.set(thread.id, { ...prev, sig, atMs: nowMs() });
  };
  let baselinePending = Boolean(deps.baseline);
  let haveSnapshot = false;
  const stats = { trackedThreads: 0, notified: 0 };

  const seqOf = (v) => (v !== null && v !== undefined && Number.isFinite(Number(v)) ? Number(v) : -Infinity);
  /** @returns {boolean} false when a newer version (or removal) is already known */
  const put = (thread, seq) => {
    if ((seqById.get(thread.id) ?? -Infinity) > seq) return false;
    liveById.set(thread.id, thread);
    seqById.set(thread.id, seq);
    trackRuns(thread);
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
    return changed;
  }

  function record(threadId, entry) {
    state.threads[threadId] = entry;
    persist();
  }

  /** @returns {Promise<void>} settles when the deliveries started by this call finish */
  /** The watcher's first start, never later than now: a clock set back must not make every new state look old (kept, so it stays put as time moves on). */
  function notBeforeNow() {
    const created = Date.parse(state.createdAt ?? "");
    if (Number.isFinite(created) && created > nowMs()) {
      state.createdAt = isoNow();
      persist();
    }
    return state.createdAt;
  }

  function evaluate() {
    if (!haveSnapshot) return Promise.resolve();
    const tracked = readTracked();
    stats.trackedThreads = tracked.length;
    const config = readConfig();
    stallMs = stallMsFor(config);
    const takeovers = takeoverOn ? scanUserMessages(tracked, config) : {};
    // Before the planner: a run end recorded here unblocks the thread's newer state in this pass.
    const hiddenSends = haveSnapshot && !baselinePending ? planHiddenEnds(tracked, config, takeovers) : [];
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
        userChecks.has(threadId) || userCheckRetry.has(threadId) || heldByHiddenEnd(threadId)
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
      persist(); // even when empty: keeps createdAt, so a restart catches up instead of re-baselining
    }
    for (const id of ids) {
      state.threads[id] = recorded[id];
      if (recorded[id].outcome === "no-config") {
        log("skip-no-config", { bot: recorded[id].bot, threadId: id, status: recorded[id].status });
      }
    }
    if (ids.length) persist();
    const pending = hiddenSends.filter((item) => !inFlight.has(item.threadId));
    for (const item of send) {
      if (inFlight.has(item.threadId)) queued.set(item.threadId, item);
      else pending.push(item);
    }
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
          persist();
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

  const isoNow = () => new Date(nowMs()).toISOString();
  /** T3 run ids end in ":ordinal:<n>"; others sort as found. */
  const ordinalOf = (runId) => {
    const m = /(\d+)$/.exec(String(runId));
    return m ? Number(m[1]) : 0;
  };

  const RUN_KEYED = new Set([...TERMINAL_RUN_STATUSES, STALLED_STATUS, "idle-unsettled"]);
  /** The recorded state is about a later run than `runId` (questions and approvals carry no run). */
  function newerRunRecorded(threadId, runId) {
    const key = state.threads[threadId]?.key;
    const sep = key ? key.indexOf(":") : -1;
    if (sep < 0 || !RUN_KEYED.has(key.slice(0, sep))) return false;
    return ordinalOf(key.slice(sep + 1)) > ordinalOf(runId);
  }

  /** Send items for runs that ended unseen; looks their end up first. Holds newer states meanwhile. */
  function planHiddenEnds(tracked, config, takeovers) {
    const out = [];
    const botOf = new Map(tracked.map((t) => [t.threadId, t.bot]));
    for (const [threadId, q] of [...hiddenEnds]) {
      const bot = botOf.get(threadId);
      const live = liveById.get(threadId);
      if (!bot || !live || live.deletedAt || isShellThreadSettled(live)) {
        hiddenEnds.delete(threadId);
        continue;
      }
      for (;;) {
        while (q.length && q[0].key && state.threads[threadId]?.key === q[0].key) q.shift(); // recorded
        const h = q[0];
        if (!h) break;
        if (live.activeRunId === h.runId) break; // still running ahead of the queued one
        if (h.waiting && h.seenActive && !h.activeNow && h.notBefore === 0) h.waiting = false;
        if (!h.status) {
          if (!h.fetching && nowMs() >= h.notBefore) lookUpRunEnd(threadId, h);
          break;
        }
        const base = { bot, key: h.key, status: h.status, at: isoNow() };
        // A newer run's state is already recorded (e.g. its stall went out while the projection still
        // showed this run going): recording this end over it would send that newer state again.
        if (newerRunRecorded(threadId, h.runId)) {
          log("hidden-end-superseded", { bot, threadId, runId: h.runId, status: h.status, recorded: state.threads[threadId]?.key ?? null });
          q.shift();
          continue;
        }
        // Recorded without sending, then on to the next run (or the latest state).
        if (Date.parse(h.at ?? "") < Date.parse(state.createdAt ?? "")) {
          record(threadId, { ...base, outcome: "baseline" });
        } else if (h.status === "completed" && (heldSeen.get(threadId)?.has(h.key) || hasDelegatedTaskPending(live))) {
          // A delegated task is out: its result starts another run, whose end is the wake.
          log("hold-delegated-task", { bot, threadId, runId: h.runId });
          record(threadId, { ...base, outcome: "delegated-pending" });
        } else if (HELD_STATES.has(takeovers[threadId]?.state)) {
          record(threadId, { ...base, outcome: "paused" });
        } else if (!dryRun && !findBotConfig(config, bot)) {
          log("skip-no-config", { bot, threadId, status: h.status });
          record(threadId, { ...base, outcome: "no-config" });
        } else {
          out.push({
            bot,
            threadId,
            key: h.key,
            payload: {
              bot,
              threadId,
              title: live.title ?? null,
              projectId: live.projectId ?? null,
              status: h.status,
              reason: wakeReason(h.status),
              at: h.at ?? isoNow(),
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
    // Moved on (the bot followed up, or a newer state was sent): nothing left to re-send.
    if (derive(live)?.key !== rec.key) return false;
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
    const payload = { ...rec.payload, resend: n };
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
    inFlight.add(threadId);
    return Promise.resolve()
      // Again just before the POST: read, settled or paused since it was planned.
      .then(() => {
        const takeovers = takeoverOn ? deps.readTakeovers().threads : {};
        return resendStillWanted(bot, threadId, rec, takeovers) ? post(entry, payload) : null;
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
        dirty = true;
        continue;
      }
      const seen = state.userSeen[threadId];
      // First sight (incl. the launch prompt), settled, already held, or a bot whose t3bot doesn't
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
    if (dirty) persist();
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
        persist();
      })
      .catch((e) => {
        log("user-check-failed", { bot, threadId, error: e?.message ?? String(e) });
        if ((handbackGen.get(threadId) ?? 0) !== gen) return;
        retryUserCheck(bot, threadId, latest, "fetch-failed");
        persist();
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
    const derived = deriveNotifyState(live, Date.now(), { ignoreDelegatedHold: true }) ?? derive(live);
    const afterHandback = Boolean(derived) && Number.isFinite(handedAt) && Date.parse(derived.at ?? "") > handedAt;
    if (derived && !afterHandback) {
      state.threads[threadId] = { bot, key: derived.key, status: derived.status, at: new Date().toISOString(), outcome: "handed-back" };
    }
    // Messages up to the handback belong to the pause; later ones are classified as usual.
    const latest = live.latestUserMessageAt ?? "";
    state.userSeen[threadId] = Number.isFinite(handedAt) && newer(latest, entry.at) ? entry.at : latest;
    queued.delete(threadId);
    deps.updateTakeover(threadId, (prev) => (prev?.state === "handed-back" ? null : prev));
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
      log("skip-no-config", { bot, threadId, status: STEPPED_IN_STATUS });
      mark({ notified: "no-config" });
      return;
    }
    if (!canSend()) return;
    steppedInFlight.add(threadId);
    Promise.resolve()
      .then(() => {
        // Again just before the POST: settled, handed back or already sent since this was scheduled.
        const current = liveById.get(threadId);
        if (current && isShellThreadSettled(current)) {
          log("skip-settled", { bot, threadId, status: STEPPED_IN_STATUS });
          return null;
        }
        const now = deps.readTakeovers().threads[threadId];
        if (now?.state !== "paused" || now.messageId !== entry.messageId || now.notified !== false) return null;
        return post(target, payload);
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
          mark({ notified: res.ok ? true : `rejected-${res.status}`, retryAfter: undefined });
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
    const base = { bot: item.bot, key: item.key, status: item.payload.status };
    // A handback while this is in flight sets the baseline; recording this older state over it
    // would make the post-delivery evaluate replay what the handback absorbed.
    const gen = handbackGen.get(item.threadId) ?? 0;
    const recordUnlessHandedBack = (entry) => {
      if ((handbackGen.get(item.threadId) ?? 0) !== gen) {
        log("record-skipped-handed-back", { bot: item.bot, threadId: item.threadId, status: item.payload.status });
        return;
      }
      record(item.threadId, entry);
    };
    // Checked at send time too: a state queued behind another delivery may belong to a thread
    // that was settled meanwhile.
    const settledNow = () => {
      const current = liveById.get(item.threadId);
      if (current && isShellThreadSettled(current)) {
        log("skip-settled", { bot: item.bot, threadId: item.threadId, status: item.payload.status });
        return true;
      }
      // This completion was seen held for a delegated task after it was planned. Still held: wait
      // (left unrecorded, planned again once the task ends with the thread still completed). The
      // thread moved on (the task's result started the next run): it is never sent.
      if (heldSeen.get(item.threadId)?.has(item.key) && current) {
        if (item.key === `completed:${current.latestRunId}` && current.status === "completed") {
          if (hasDelegatedTaskPending(current)) {
            log("hold-delegated-task", { bot: item.bot, threadId: item.threadId, status: item.payload.status });
            return true;
          }
        } else {
          log("hold-delegated-task", { bot: item.bot, threadId: item.threadId, status: item.payload.status, dropped: true });
          record(item.threadId, { ...base, at: isoNow(), outcome: "delegated-pending" });
          return true;
        }
      }
      // A stall that no longer holds (the task's result started the next run, the task ended, or new
      // activity restarted the window): not sent. Left unrecorded, so a later stall of the same run
      // still goes out.
      if (item.payload.status === STALLED_STATUS && current && derive(current)?.key !== item.key) {
        log("skip-stalled-moved-on", { bot: item.bot, threadId: item.threadId, status: current.status });
        return true;
      }
      // Same for a user who stepped in meanwhile: recorded as seen, so handback won't replay it.
      if (takeoverOn && HELD_STATES.has(deps.readTakeovers().threads[item.threadId]?.state)) {
        log("skip-paused", { bot: item.bot, threadId: item.threadId, status: item.payload.status });
        record(item.threadId, { ...base, at: new Date().toISOString(), outcome: "paused" });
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
        record(item.threadId, { ...base, at: isoNow(), outcome: "seen-by-bot" });
        return true;
      }
      return false;
    };
    if (settledNow()) return Promise.resolve();
    if (dryRun) {
      log("notify-dry-run", { payload: item.payload });
      const now = isoNow();
      record(item.threadId, { ...base, at: now, outcome: "dry-run", payload: item.payload, sentAt: now });
      stats.notified++;
      return Promise.resolve();
    }
    inFlight.add(item.threadId);
    const flightKey = `${item.threadId}|${item.key}`;
    let postStartedAt = null;
    let sentPayload = item.payload;
    const entry = findBotConfig(readConfig(), item.bot);
    return Promise.resolve()
      // Again just before the POST: the rest of a stream chunk (e.g. completion, then settle) is
      // applied between deliver() and this microtask, and more can happen while the result is built.
      .then(() => {
        if (settledNow()) return null;
        const send = (payload) => {
          sentPayload = payload;
          postStartedAt = isoNow();
          return post(entry, payload);
        };
        if (!wantsResult(item.payload.status)) return send(item.payload);
        return withResult(item).then((payload) => {
          // Handed back, or this run's state recorded (e.g. by a handback), while the result was built.
          const cur = state.threads[item.threadId]?.key;
          if ((handbackGen.get(item.threadId) ?? 0) !== gen || cur === item.key || isCoveredBy(cur, item.key)) {
            log("skip-absorbed", { bot: item.bot, threadId: item.threadId, status: item.payload.status });
            return null;
          }
          return settledNow() ? null : send(payload);
        });
      })
      .catch((e) => ({ ok: false, attempts: 0, error: e?.message ?? String(e) }))
      .then((res) => {
        if (res === null) return;
        log(res.ok ? "notified" : "notify-failed", {
          bot: item.bot,
          threadId: item.threadId,
          status: item.payload.status,
          http: res.status ?? null,
          attempts: res.attempts,
          ...(res.ok ? {} : { error: res.error, permanent: Boolean(res.permanent) }),
        });
        if (res.ok || res.permanent) {
          failedRounds.delete(flightKey);
          recordUnlessHandedBack({
            ...base,
            at: isoNow(),
            outcome: res.ok ? "notified" : `rejected-${res.status}`,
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
    const runId = sep >= 0 ? item.key.slice(sep + 1) : null;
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
      typeof fetch === "function" ? attempt(() => fetch(item.threadId)) : null,
      typeof deps.headCommit === "function" ? attempt(() => deps.headCommit({ worktreePath: live.worktreePath, branch: live.branch })) : null,
    ])
      .then(([projection, commit]) => ({ ...item.payload, result: buildWakeResult({ status, shellThread: live, projection, runId, commit }) }))
      .catch((e) => {
        log("result-failed", { bot: item.bot, threadId: item.threadId, error: e?.message ?? String(e) });
        return item.payload;
      });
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
    stats,
    liveById,
    get haveSnapshot() {
      return haveSnapshot;
    },
  };
}
