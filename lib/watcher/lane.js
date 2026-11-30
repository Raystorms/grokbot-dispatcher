/**
 * One backend's part of the running watcher (a lane): the backend's worker, a watcher core fed only that
 * backend's tracked threads and keeping its own state file (lib/paths.js `notifyStatePath`), the poll loop,
 * the event stream and the credentials keeper. lib/watcher/runtime.js runs one lane per backend that has
 * tracked threads, plus the selected backend's (the primary lane) always.
 * Over 400 lines: createLane is where every dependency the core takes is bound to the lane's worker (one entry
 * each, most with its timeout and reset rule), and keeping them in one place is what makes a lane readable.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { redactedError } from "../redact.js";
import { withTimeout } from "../timeouts.js";
import { botSentLogPath, botsDir, watchDir } from "../paths.js";
import { readNotifyConfig } from "../state/notify-config.js";
import { readSettings } from "../state/settings.js";
import { deliverWake } from "../notify-send.js";
import { toWake } from "../wake/format.js";
import { readNotifyState, writeNotifyState } from "../state/notify-state-store.js";
import { getThread, markReopened, patchThread, settledSection, settleThreads, unsettleThreads } from "../state/thread-store.js";
import { createWatcherCore } from "./core/index.js";
import { createPollLoop } from "./poll-loop.js";
import { forgetSentMessage, recordSentMessage, sentByThread } from "../state/sent-log.js";
import { clearTakeovers, readTakeovers, updateTakeover } from "../state/takeover-store.js";
import { readAutoResumeOptOuts } from "../state/auto-resume-store.js";
import { lastReadAt, readReadState } from "../state/read-state-store.js";
import { headCommit } from "../wake/result.js";
import { createWakePrStatusReader } from "../repo/checks.js";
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

/**
 * The writer of a lane's Settled section (`settled`, from thread-store.js settledSection for `backend`, which the core
 * changes in memory): each call writes the moves since the last one that landed to the thread store, threads gone
 * from the section back to Active first (unsettleThreads), then those new or changed in it to Settled (settleThreads).
 * A thread written to Settled loses its takeover entry (takeover-store.js clearTakeovers: a settled thread is nobody's
 * to hold, whether it was settled with `settle` or in the backend's own app); a failure there is logged, the move stands.
 * After a write that failed (it may have landed in part), the next call compares with the store itself. Returns
 * false when nothing could be written (the core then keeps the threads where they were and tries again), or when a
 * successor owns the files (`ownsState`). Without `writesStore` the moves stay in memory.
 * @returns {() => boolean}
 */
export function settledWriter(settled, { backend, log = () => {}, ownsState, writesStore = true, store = {}, dropTakeovers } = {}) {
  // takeover.json is the watcher's (lib/paths.js takeoverStatePath), in the data folder of a watcher that writes the
  // store; a store in another folder (`store.dir`) has its own next to it.
  const drop = dropTakeovers ?? ((ids) => clearTakeovers(ids, store.dir ? { takeoverFile: path.join(store.dir, "takeover.json") } : {}));
  const entriesOf = (section) => new Map(Object.entries(section.threads).map(([id, e]) => [id, JSON.stringify(e)]));
  /** What the store holds, as far as this writer knows; null after a failed write (read from the store again). */
  let written = entriesOf(settled);
  return () => {
    try {
      if (written === null) written = writesStore ? entriesOf(settledSection(backend, store)) : new Map();
      const now = entriesOf(settled);
      const outs = [...now].filter(([id, text]) => written.get(id) !== text).map(([id]) => id);
      const backs = [...written.keys()].filter((id) => !now.has(id));
      if (!outs.length && !backs.length) return true;
      if (ownsState && !ownsState()) {
        log("state-write-skipped-not-owner", { file: "threads" });
        return false;
      }
      if (writesStore) {
        if (backs.length) unsettleThreads(backs, store);
        if (outs.length) {
          const entries = outs.map((threadId) => ({ threadId, settledAt: settled.threads[threadId].settledAt, wakeRecord: settled.threads[threadId].record ?? null }));
          settleThreads(entries, store);
          try {
            drop(outs);
          } catch (e) {
            log("takeover-write-failed", { threads: outs.length, error: e?.message ?? String(e) });
          }
        }
      }
      written = now;
      return true;
    } catch (e) {
      written = null;
      log("state-write-failed", { file: "threads", error: e?.message });
      return false;
    }
  };
}

/**
 * Keep the PR links and branch a wake's result block names on the thread's record in the store (added to the links
 * it has; nothing is written when they are there already). Never throws: a failed write is logged.
 */
export function noteThreadLinks(payload, log = () => {}) {
  const result = payload?.result;
  const threadId = payload?.threadId;
  if (!result || typeof threadId !== "string") return;
  try {
    // Read without the store's cache: the watcher keeps no copy of every record.
    const known = getThread(threadId, { cache: false });
    if (!known) return;
    const found = Array.isArray(result.prUrls) ? result.prUrls.filter((u) => typeof u === "string" && u) : [];
    const have = Array.isArray(known.prUrls) ? known.prUrls : [];
    const prUrls = [...have, ...found.filter((u) => !have.includes(u))];
    const branch = typeof result.branch === "string" && result.branch ? result.branch : known.branch;
    if (prUrls.length === have.length && branch === known.branch) return;
    patchThread(threadId, { prUrls, branch }, { cache: false });
  } catch (e) {
    log("state-write-failed", { file: "threads", error: e?.message });
  }
}

/** One organize call of the watcher's (keep-open: unsettle, or settle again), bounded; a failure about the session resets it. */
async function organizeCall(worker, action, threadId) {
  try {
    return await withTimeout((async () => worker.organize[action](threadId))(), DISPATCH_TIMEOUT_MS, `${action} timed out`);
  } catch (e) {
    // Refusals about the thread itself (archived, gone) say nothing about the session.
    if (e?.code !== "thread-archived" && e?.code !== "thread-gone") worker.reset();
    throw e;
  }
}

/** The tracked threads that belong to `backend` (each record names its backend; see thread-store.js trackedThreads). */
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
 * @param {() => object[]} opts.readTracked every tracked thread (thread-store.js trackedThreads); the lane keeps its own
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
 * @param {() => number} [opts.now] the core's clock (tests: one set back to when recorded fixtures were made)
 */
export function createLane({ worker, primary, status, report, readTracked, lateStart = false, startedAt, previousSeenAt, log, canSend, ownsState, excludePids, onGiveUp, dryRun = false, mergeWake, later = (ms, fn) => setTimeout(fn, ms), now }) {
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
  // The Settled section: this backend's Settled threads in the thread store (lib/state/thread-store.js). The core
  // moves threads in and out of it in memory (retire.js); each move is written to the store at once, as the
  // difference from what was last written. A dry run, or a watcher with a folder of its own
  // (GROKBOT_DISPATCHER_WATCH_DIR), keeps its moves in memory: the store's Settled threads are the real watcher's.
  const writesStore = !dryRun && path.resolve(watchDir()) === path.resolve(botsDir());
  const settled = settledSection(backend);
  const core = createWatcherCore({
    state: stateHolder.state,
    settled,
    persistSettled: settledWriter(settled, { backend, log, ownsState, writesStore }),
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
    // settings.json, for the dispatcher's default wake pool window (`wakePoolSeconds`).
    readSettings: () => readSettings(),
    // Through the bot's connector (lib/notifiers/); the core only builds payloads and decides when. The PRs and
    // branch a wake's result found go into the thread's record, so the store can be searched by them.
    post: (entry, payload, opts) => {
      if (writesStore) noteThreadLinks(payload, log);
      return deliverWake(entry, toWake(payload), opts);
    },
    // Usage left on every wake: the backend's reader (t3: the provider caches), cached briefly, short timeout.
    usageForWake: worker.supports("usage") ? worker.usage.wakeReader().forWake : undefined,
    log,
    canSend,
    dryRun,
    mergeWake,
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
    // A result wake's PR status (state, mergeable, checks), read with gh: cached a minute, short timeout.
    prStatusForWake: createWakePrStatusReader(),
    recordedPrUrls: (threadId) => getThread(threadId)?.prUrls ?? [],
    // An approval wake says who decides: the bot (`approve`), or the user when the backend takes no answers.
    answersRequests: worker.supports("requests"),
    // Low-usage pause (lib/watcher/core/pause/controller.js): the messages it sends, each recorded in the bot's sent log first.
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
    recordSent: (bot, threadId, messageId, kind) => recordSentMessage(bot, threadId, messageId, { kind }),
    forgetSent: (bot, threadId, messageId) => forgetSentMessage(bot, threadId, messageId),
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
    readAtOf: (bot) => readReadState(bot).readAt,
    hasSentLog: (bot) => existsSync(botSentLogPath(bot)),
    later,
    ...(now ? { now } : {}),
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
    // A thread the bot keeps open (`keep-open`) that its backend settled by itself is unsettled again
    // (lib/watcher/core/keep-open.js). Not by a watcher that changes no session (a dry run, or one with its own folder).
    // Marked reopened by the bot, as `unsettle` marks it: should the thread still end up in the Settled section (its
    // update seen too late), its unsettled state there is the bot's, not the user's.
    reopenThread:
      writesStore && worker.supports("organize")
        ? async (threadId) => {
            const out = await organizeCall(worker, "unsettle", threadId);
            markReopened(threadId);
            return out;
          }
        : undefined,
    // A bot's `settle` that landed while that unsettle was on its way is made again.
    settleThread: writesStore && worker.supports("organize") ? (threadId) => organizeCall(worker, "settle", threadId) : undefined,
    // The store's mark as it is now (read without the store's cache: the watcher keeps no copy of every record).
    isKeptOpen: (threadId) => getThread(threadId, { cache: false })?.keepOpen === true,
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
      const msg = redactedError(e);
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
        // Only the real watcher changes sessions (claude: turning a settled one's Remote Control off); a dry run, or
        // one with a folder of its own, only watches.
        act: writesStore,
      });
      pollLoop = createPollLoop({ poll, isConnected: () => stream.connected });

      authKeeper.start();
      await pollLoop.start();
      stream.start();
    },
  };
}
