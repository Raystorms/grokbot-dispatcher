/**
 * One backend's part of the running watcher (a lane): the backend's worker, a watcher core fed only that
 * backend's tracked threads and keeping its own state file (lib/paths.js `notifyStatePath`), the poll loop,
 * the event stream and the credentials keeper. lib/watcher/runtime.js runs one lane per backend that has
 * tracked threads, plus the selected backend's (the primary lane) always.
 */
import { existsSync } from "node:fs";
import { redactSecrets } from "../redact.js";
import { withTimeout } from "../timeouts.js";
import { botSentLogPath } from "../paths.js";
import { readNotifyConfig } from "../state/notify-config.js";
import { deliverWake } from "../notify-send.js";
import { toWake } from "../wake/format.js";
import { readNotifyState, writeNotifyState } from "../state/notify-state-store.js";
import { readSettledThreads, writeSettledThreads } from "../state/settled-store.js";
import { createWatcherCore } from "./core/index.js";
import { createPollLoop } from "./poll-loop.js";
import { recordSentMessage, sentByThread } from "../state/sent-log.js";
import { readTakeovers, updateTakeover } from "../state/takeover-store.js";
import { readAutoResumeOptOuts } from "../state/auto-resume-store.js";
import { lastReadAt } from "../state/read-state-store.js";
import { headCommit } from "../wake/result.js";
import { watchJobExits } from "../worktree/jobs/exit-watch-win.js";
import { listProcesses } from "../worktree/jobs/list-processes-win.js";
import { createAuthKeeper, makeAuthAlert } from "./auth-keeper.js";

/** The backend unreachable this long: the primary lane gives up (the watcher exits; see runtime.js). */
export const GIVE_UP_UNREACHABLE_MS = 30 * 60_000;
const RESULT_LOOKUP_TIMEOUT_MS = 15_000;
const PROJECTION_LOOKUP_TIMEOUT_MS = 60_000;
/** One command the watcher sends itself (a low-usage pause: the ask, the compaction, the resume). */
const DISPATCH_TIMEOUT_MS = 30_000;
/** One shell snapshot (token + request + body); the fetch has none of its own, and a hang here holds the first poll and the stream start. */
const POLL_TIMEOUT_MS = 45_000;

/** The tracked threads that belong to `backend` (each record names its backend; see readTrackedThreads). */
export function ownThreads(tracked, backend) {
  return tracked.filter((t) => t?.backend === backend);
}

/**
 * The watcher's lanes: the primary (selected) backend's from the start, and one for each other backend
 * once a thread of it is tracked. A backend this build doesn't have, or one without `events`, gets none:
 * its threads get no wakes (logged once per backend).
 * @param {object} deps
 * @param {object} deps.primary the selected backend's worker
 * @param {(worker: object, opts: { lateStart: boolean }) => object} deps.openLane build a lane (createLane) for a worker
 * @param {(name: string) => object | null} deps.workerFor a worker for the backend of that name; null when there is none
 * @param {(event: string, fields?: object) => void} deps.log
 */
export function createLaneSet({ primary, openLane, workerFor, log }) {
  /** backend name -> lane, in the order they were added (the primary lane first) */
  const lanes = new Map([[primary.backend, openLane(primary, { lateStart: false })]]);
  const skipped = new Set();
  return {
    lanes,
    primary: lanes.get(primary.backend),
    /**
     * A lane for each backend of `tracked` that has none yet (`lateStart`: the watcher already runs).
     * @returns {object[]} the new lanes, not started
     */
    addFor(tracked, { lateStart }) {
      const added = [];
      for (const name of new Set(tracked.map((t) => t?.backend))) {
        if (typeof name !== "string" || lanes.has(name) || skipped.has(name)) continue;
        const worker = workerFor(name);
        if (!worker?.supports("events")) {
          skipped.add(name);
          const shown = name.replace(/[^\w.-]/g, "?").slice(0, 40);
          log(worker ? "backend-unsupported" : "backend-unknown", {
            backend: shown,
            ...(worker ? { capability: "events" } : {}),
            error: worker
              ? `The "${shown}" backend has no event stream (events): its threads get no wakes`
              : `Threads are tracked on the "${shown}" backend, which this grokbot-dispatcher doesn't have: they get no wakes`,
          });
          continue;
        }
        const lane = openLane(worker, { lateStart });
        lanes.set(name, lane);
        added.push(lane);
      }
      return added;
    },
  };
}

/**
 * Build a lane (nothing runs until `start()`). Everything it reads from or sends to the worker side goes
 * through the worker's `events` capability (t3: live updates from `orchestration.subscribeShell`, and
 * `GET /api/orchestration/shell` on start and every poll interval as safety net and catch-up).
 * @param {object} opts
 * @param {object} opts.worker the backend's worker (openWorker); must support `events`
 * @param {boolean} opts.primary the selected backend's lane: it alone gives up when its backend stays unreachable
 * @param {object} opts.status where the lane keeps `stream`, `lastEventAt`, `lastPollAt`, `lastError` and `auth`
 *   (the pid record itself for the primary lane, its entry under `backends` for any other)
 * @param {() => void} opts.report the lane's status or counts changed: write the pid record
 * @param {() => object[]} opts.readTracked every tracked thread (readTrackedThreads); the lane keeps its own
 * @param {boolean} [opts.lateStart] started after the watcher was (the backend's first thread came later):
 *   its threads are all new, so a new state file records nothing as a baseline
 * @param {string} opts.startedAt when the watcher started (a new state file's `createdAt`)
 * @param {string | null} opts.previousSeenAt when the previous watcher last heard from this backend
 * @param {(event: string, fields?: object) => void} opts.log
 * @param {() => boolean} opts.canSend false once another watcher owns the pid file
 * @param {() => boolean} opts.ownsState false once a successor owns the state files
 * @param {() => number[]} opts.excludePids the watcher's own pids (never a background job)
 * @param {(minutes: number) => void} [opts.onGiveUp] the primary lane's backend stayed unreachable too long
 * @param {boolean} [opts.dryRun]
 * @param {(ms: number, fn: () => void) => void} [opts.later] schedules the core's re-checks (tests: a timer that
 *   doesn't hold the process open)
 */
export function createLane({ worker, primary, status, report, readTracked, lateStart = false, startedAt, previousSeenAt, log, canSend, ownsState, excludePids, onGiveUp, dryRun = false, later = (ms, fn) => setTimeout(fn, ms) }) {
  const backend = worker.backend;
  if (!worker.supports("usage")) {
    log("backend-unsupported", { capability: "usage", error: `The "${backend}" backend reports no usage: wakes carry no usage block and the low-usage pause is off` });
  }
  if (!worker.supports("limits")) {
    log("backend-unsupported", { capability: "limits", error: `The "${backend}" backend can't resume a thread at its usage limit's reset: limit wakes say autoResume false` });
  }

  const stateHolder = readNotifyState({ backend });
  if (!stateHolder.state.createdAt) stateHolder.state.createdAt = startedAt;
  let lastWritten = null;
  // The Settled section (lib/state/settled-store.js): written at once, and only when a thread moves in or out.
  const settled = readSettledThreads({ backend });
  let settledWritten = JSON.stringify(settled.threads);
  const core = createWatcherCore({
    state: stateHolder.state,
    settled,
    // False when not written, so the core keeps a thread where it was (and tries again on the next pass).
    persistSettled: () => {
      try {
        const text = JSON.stringify(settled.threads);
        if (text === settledWritten) return true;
        if (ownsState && !ownsState()) {
          log("state-write-skipped-not-owner", { file: "settled" });
          return false;
        }
        writeSettledThreads(settled, { backend });
        settledWritten = text;
        return true;
      } catch (e) {
        log("state-write-failed", { file: "settled", error: e?.message });
        return false;
      }
    },
    baseline: !stateHolder.exists && !lateStart,
    persist: () => {
      try {
        const text = JSON.stringify(stateHolder.state);
        if (text === lastWritten) return true;
        writeNotifyState(stateHolder.state, { backend });
        lastWritten = text;
        return true;
      } catch (e) {
        log("state-write-failed", { error: e?.message });
        return false;
      }
    },
    ownsState,
    readTracked: () => ownThreads(readTracked(), backend),
    readConfig: () => readNotifyConfig(),
    // Through the bot's connector (lib/notifiers/); the core only builds payloads and decides when.
    post: (entry, payload) => deliverWake(entry, toWake(payload)),
    // Usage left on every wake: the backend's reader (t3: the provider caches), cached briefly, short timeout.
    usageForWake: worker.supports("usage") ? worker.usage.wakeReader().forWake : undefined,
    log,
    canSend,
    dryRun,
    fetchProjection: async (threadId) => {
      try {
        // Bounded as a whole (the RPC's own timeout starts after the ticket request): a hung lookup
        // must not hold a hidden run's end, and so the thread's newer states, forever.
        return await withTimeout(
          (async () => worker.events.projection(threadId))(),
          PROJECTION_LOOKUP_TIMEOUT_MS,
          "projection lookup timed out",
        );
      } catch (e) {
        worker.reset();
        throw e;
      }
    },
    // A wake's result block: a short timeout, as the wake waits for it.
    fetchResultProjection: async (threadId) => {
      try {
        // The RPC's own timeout starts after the ticket request, so bound the whole lookup too.
        return await withTimeout(
          (async () => worker.events.projection(threadId, { timeoutMs: RESULT_LOOKUP_TIMEOUT_MS }))(),
          RESULT_LOOKUP_TIMEOUT_MS + 2000,
          "result lookup timed out",
        );
      } catch (e) {
        worker.reset();
        throw e;
      }
    },
    headCommit: (where) => headCommit(where),
    // An approval wake says who decides: the bot (`approve`), or the user when the backend takes no answers.
    answersRequests: worker.supports("requests"),
    // Low-usage pause (lib/usage/pause/controller.js): the messages it sends, each recorded in the bot's sent log first.
    messageIds: () => worker.events.messageIds(),
    deliveryFor: async (projection) => worker.events.deliveryFor(projection),
    sendMessage: async (threadId, message) => {
      try {
        return await withTimeout(
          (async () => worker.events.message(threadId, message))(),
          DISPATCH_TIMEOUT_MS,
          "dispatch timed out",
        );
      } catch (e) {
        worker.reset();
        throw e;
      }
    },
    recordSent: (bot, threadId, messageId) => recordSentMessage(bot, threadId, messageId),
    // What a thread has handed off and still waits on, in the backend's terms (holds its completed wake).
    pendingWork: (thread) => worker.events.pendingWork(thread),
    // Uncommitted changes and long-running processes in the thread's worktree (worktree stall detection).
    worktreeSignals: (thread) => worker.events.worktreeSignals(thread),
    // Backend-specific run ordering (used by the watcher core for folding and skip logic).
    runOrdinal: worker.supports("runs") ? (id) => worker.runs.ordinal(id) : undefined,
    listProcesses: () => listProcesses(),
    watchJobExits: (recs, onEvent) => watchJobExits(recs, onEvent),
    excludePids,
    previousSeenAt,
    env: process.env,
    readSent: (threadId) => sentByThread(threadId),
    lastReadAt: (bot, threadId) => lastReadAt(bot, threadId),
    hasSentLog: (bot) => existsSync(botSentLogPath(bot)),
    later,
    // Limit auto-resume, on by default (lib/limit-resume.js): the backend resumes a limit-stopped thread at the reset.
    armLimitResume: worker.supports("limits")
      ? async (threadId, opts = {}) => {
          // Given up on (timed out): it must not go out late, after the watcher has moved on.
          let abandoned = false;
          const stillWanted = () => !abandoned && (opts.stillWanted ? opts.stillWanted() : true);
          try {
            return await withTimeout(
              (async () => worker.limits.autoResume(threadId, { ...opts, stillWanted }))(),
              DISPATCH_TIMEOUT_MS,
              "auto-resume timed out",
            );
          } catch (e) {
            abandoned = true;
            // Refusals about the thread itself (not limited, no reset time) say nothing about the session.
            if (e?.code !== "not-limited" && e?.code !== "no-reset-time") worker.reset();
            throw e;
          }
        }
      : undefined,
    readAutoResumeOptOuts: () => readAutoResumeOptOuts(),
    readTakeovers: () => readTakeovers(),
    updateTakeover: (threadId, fn) => {
      try {
        return updateTakeover(threadId, fn);
      } catch (e) {
        // e.g. takeover.json unreadable: log and carry on (the update is retried on a later pass).
        log("takeover-write-failed", { threadId, error: e?.message ?? String(e) });
        return null;
      }
    },
  });

  let evalTimer = null;
  const scheduleEvaluate = () => {
    if (evalTimer) return;
    evalTimer = setTimeout(() => {
      evalTimer = null;
      core.evaluate();
    }, 300);
  };

  // Renews the credentials ahead of expiry, and tells every bot when they are failing.
  const authKeeper = createAuthKeeper({
    renew: worker.supports("auth") ? () => worker.auth.renew() : undefined,
    log,
    alert: makeAuthAlert({ readConfig: () => readNotifyConfig(), deliver: deliverWake, log, dryRun, canSend }),
    onChange: () => {
      status.auth = authKeeper.status();
      report();
    },
  });

  let unreachableSince = null;
  const poll = async () => {
    try {
      const shell = await withTimeout((async () => worker.events.snapshot())(), POLL_TIMEOUT_MS, "shell snapshot timed out");
      status.lastPollAt = new Date().toISOString();
      if (status.lastError) log("poll-recovered");
      status.lastError = null;
      unreachableSince = null;
      authKeeper.noteRequestOk();
      core.applyHttpSnapshot(shell);
      core.evaluate();
    } catch (e) {
      worker.reset();
      const msg = redactSecrets(e?.message ?? String(e));
      if (status.lastError !== msg) log("poll-failed", { error: msg });
      status.lastError = msg;
      // A refused key is no reason to exit: a restart would be refused the same way, and this watcher picks
      // up a fixed or renewed key on its next poll. The bots are told instead.
      if (authKeeper.noteRequestFailed(e)) unreachableSince = null;
      else unreachableSince ??= Date.now();
      // Only the primary lane gives up: another backend that is down must not stop the wakes of the rest.
      if (primary && unreachableSince !== null && Date.now() - unreachableSince > GIVE_UP_UNREACHABLE_MS) {
        onGiveUp?.(Math.round((Date.now() - unreachableSince) / 60_000));
      }
    }
    report();
  };

  return {
    backend,
    primary,
    core,
    /**
     * Start polling and streaming; resolves after the first poll (as the watcher always started).
     * @returns {Promise<void>}
     */
    async start() {
      let pollLoop = null;
      // A socket that can't be opened drops the session too (in the backend).
      const stream = worker.events.stream({
        onValues: (values) => {
          status.stream = "connected";
          status.lastEventAt = new Date().toISOString();
          if (core.applyStreamValues(values)) scheduleEvaluate();
        },
        onDrop: () => {
          status.stream = "disconnected";
          // Catch up on what the stream may have missed, then poll fast until it is back.
          pollLoop?.kick();
        },
        onConnectFailed: () => {
          status.stream = "disconnected";
        },
        log,
      });
      pollLoop = createPollLoop({ poll, isConnected: () => stream.connected });

      authKeeper.start();
      await pollLoop.start();
      stream.start();
    },
  };
}
