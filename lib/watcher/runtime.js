/** The running watcher process (`watch --run`): claims the pid file, runs the core, the poll loop and the stream. */
import { existsSync, unlinkSync } from "node:fs";
import path from "node:path";
import { redactSecrets } from "../redact.js";
import { withTimeout } from "../timeouts.js";
import { botSentLogPath, dataDir, dryRunWatchDir, watcherPidPath, watcherSpawnLockPath } from "../paths.js";
import { openWorker } from "../backend/index.js";
import { readNotifyConfig } from "../state/notify-config.js";
import { deliverWake } from "../notify-send.js";
import { toWake } from "../wake/format.js";
import { readNotifyState, readTrackedThreads, writeNotifyState } from "../state/notify-state-store.js";
import { createWatcherCore } from "./core/index.js";
import { createPollLoop } from "../watch-stream.js";
import { recordSentMessage, sentByThread } from "../state/sent-log.js";
import { readTakeovers, updateTakeover } from "../state/takeover-store.js";
import { readAutoResumeOptOuts } from "../state/auto-resume-store.js";
import { lastReadAt } from "../state/read-state-store.js";
import { headCommit } from "../wake/result.js";
import { watchJobExits } from "../worktree/jobs/exit-watch-win.js";
import { listProcesses } from "../worktree/jobs/list-processes-win.js";
import { readSettings } from "../state/settings.js";
import { startTray } from "../tray/index.js";
import { makeLogger } from "./logger.js";
import { createAuthKeeper, makeAuthAlert } from "./auth-keeper.js";
import {
  BIN_PATH,
  codeStamp,
  exitWhenStopped,
  flushStateOnExit,
  isReplaceableBy,
  makeStatusWriter,
  previousSeenAt,
  readLastWatcher,
  readPidFile,
  recordLastWatcher,
  STOP_CHECK_MS,
  stopWatcher,
  watcherLiveness,
} from "./supervisor.js";

export const HEARTBEAT_MS = 15_000;
/** T3 unreachable this long: exit; the next command starts a fresh watcher (not while it refuses the key: see auth-keeper.js). */
export const GIVE_UP_UNREACHABLE_MS = 30 * 60_000;
const OWNERSHIP_SETTLE_MS = 1500;
const RESULT_LOOKUP_TIMEOUT_MS = 15_000;
const PROJECTION_LOOKUP_TIMEOUT_MS = 60_000;
/** One command the watcher sends itself (a low-usage pause: the ask, the compaction, the resume). */
const DISPATCH_TIMEOUT_MS = 30_000;
/** One shell snapshot (token + request + body); the fetch has none of its own, and a hang here holds the first poll and the stream start. */
const POLL_TIMEOUT_MS = 45_000;

/**
 * Long-running watcher loop (`grokbot-dispatcher watch --run [--dry-run]`). Everything it reads from or sends to
 * the worker side goes through the backend's `events` capability (lib/backend/; t3: live updates from
 * `orchestration.subscribeShell`, and `GET /api/orchestration/shell` on start and every poll interval
 * as safety net and catch-up).
 */
export async function runWatcher({ dryRun = false } = {}) {
  const log = makeLogger();
  // Any bot's session: one watcher serves every bot. A failed request drops it (reset), so the
  // next one reads the session again.
  let worker;
  try {
    worker = openWorker({});
  } catch (e) {
    log("exit-backend", { error: e?.message ?? String(e) });
    return;
  }
  if (!worker.supports("events")) {
    log("exit-backend", { error: `The "${worker.backend}" backend has no event stream (events), so the watcher can't run` });
    return;
  }
  process.on("unhandledRejection", (e) => log("unhandled-rejection", { error: e?.message ?? String(e) }));
  /** Stops the exit handler that writes the core's pending state (set once the core runs). */
  let dropExitFlush = () => {};
  process.on("uncaughtException", (e) => {
    log("crash", { error: e?.message ?? String(e) });
    // Thrown in the middle of an update, so what is pending may be half of one: not written. The state
    // file stays as the last write left it, made between updates (a gathered write runs from its own
    // timer, persistNow after a whole change), at most PERSIST_COALESCE_MS behind and with every recorded wake.
    dropExitFlush();
    process.exit(1);
  });
  const pidFile = watcherPidPath();
  const startedAt = new Date().toISOString();
  const stamp = codeStamp();
  const status = {
    pid: process.pid,
    startedAt,
    codeStamp: stamp,
    binPath: BIN_PATH,
    dryRun,
    heartbeatAt: startedAt,
    stream: "connecting",
    trackedThreads: 0,
    lastEventAt: null,
    lastPollAt: null,
    notified: 0,
    lastError: null,
    // The credentials' expiry, renewal and any problem with them (auth-keeper.js); null until the first check.
    auth: null,
    tray: { running: false, pid: null, reason: "not-started" },
    // It exits once its pid file is gone (exitWhenStopped), so a stop waits for that instead of killing it.
    stopCheckMs: STOP_CHECK_MS,
  };

  const ownsPidFile = () => readPidFile()?.pid === process.pid;
  const existing = readPidFile();
  if (
    watcherLiveness(existing).running &&
    existing.pid !== process.pid &&
    !isReplaceableBy(existing, BIN_PATH, stamp)
  ) {
    log("exit-duplicate", { otherPid: existing.pid });
    return;
  }

  // Only the claim and the owner write the pid file: a replaced watcher that wakes up (sleep,
  // slow poll) must exit, not take the file back from its successor.
  let claimed = false;
  /** Writes the core's pending state (set once the core runs). */
  let flushState = () => {};
  const writeStatusFile = makeStatusWriter(pidFile, { beforeWrite: () => flushState() });
  const writeStatus = ({ heartbeat = false } = {}) => {
    if (claimed) {
      if (!existsSync(pidFile)) {
        log("exit-stopped");
        process.exit(0);
      }
      const info = readPidFile();
      if (!info) return; // caught mid-write: skip this write
      if (info.pid !== process.pid) {
        log("exit-replaced", { otherPid: info.pid });
        process.exit(0);
      }
    }
    status.heartbeatAt = new Date().toISOString();
    try {
      writeStatusFile(status, { heartbeat });
    } catch {
      /* ignore */
    }
  };
  writeStatus();
  try {
    unlinkSync(watcherSpawnLockPath());
  } catch {
    /* ignore */
  }
  log("start", { codeStamp: stamp, dryRun });

  // Single instance: whoever last wrote the pid file wins. Nothing is sent until that settles,
  // and every send re-checks it, so a racing (or just-woken) loser cannot double-notify.
  await new Promise((r) => setTimeout(r, OWNERSHIP_SETTLE_MS));
  if (!ownsPidFile()) {
    log("exit-lost-lock");
    return;
  }
  claimed = true;
  // `watch --stop` and a replacing start remove the pid file and wait for this exit (see endWatcher).
  exitWhenStopped({ pidFile, log });

  // The tray icon (lib/tray/): shows the watcher runs and lets the user stop it. Killed when the watcher exits.
  const tray = startTray({
    dryRun,
    settings: readSettings(),
    dataDir: dataDir(),
    log,
    onChange: (t) => {
      status.tray = t;
      writeStatus();
    },
    // Same path as `watch --stop`, then exit (the pid file is gone, so no successor is disturbed).
    stopWatcher: () => {
      // A replaced watcher's tray (it hasn't noticed yet) must not stop its successor: one read decides.
      const r = stopWatcher({ onlyPid: process.pid });
      if (r.notOwner) {
        log("exit-replaced", { otherPid: r.pid, by: "tray" });
        process.exit(0);
      }
      log("exit-stopped", { by: "tray" });
      process.exit(0);
    },
  });
  status.tray = tray.status();
  writeStatus();

  if (!worker.supports("usage")) {
    log("backend-unsupported", { capability: "usage", error: `The "${worker.backend}" backend reports no usage: wakes carry no usage block and the low-usage pause is off` });
  }
  if (!worker.supports("limits")) {
    log("backend-unsupported", { capability: "limits", error: `The "${worker.backend}" backend can't resume a thread at its usage limit's reset: limit wakes say autoResume false` });
  }

  const stateHolder = readNotifyState();
  if (!stateHolder.state.createdAt) stateHolder.state.createdAt = startedAt;
  // The watcher this one follows: stopped (`watch --stop` kept its record), or killed (its pid file is left).
  const before = previousSeenAt(existing?.pid !== process.pid ? existing : null, readLastWatcher());
  const ownPids = () =>
    [process.pid, readPidFile()?.pid, readPidFile({ pidFile: path.join(dryRunWatchDir(), "watch.pid.json") })?.pid].filter(Number.isInteger);
  let lastWritten = null;
  const core = createWatcherCore({
    state: stateHolder.state,
    baseline: !stateHolder.exists,
    persist: () => {
      try {
        const text = JSON.stringify(stateHolder.state);
        if (text === lastWritten) return;
        writeNotifyState(stateHolder.state);
        lastWritten = text;
      } catch (e) {
        log("state-write-failed", { error: e?.message });
      }
    },
    // Not when a successor has taken the pid file (a missing one is `watch --stop`: still this watcher's to write).
    ownsState: () => {
      const info = readPidFile();
      return !info || info.pid === process.pid;
    },
    readTracked: () => readTrackedThreads(),
    readConfig: () => readNotifyConfig(),
    // Through the bot's connector (lib/notifiers/); the core only builds payloads and decides when.
    post: (entry, payload) => deliverWake(entry, toWake(payload)),
    // Usage left on every wake: the backend's reader (t3: the provider caches), cached briefly, short timeout.
    usageForWake: worker.supports("usage") ? worker.usage.wakeReader().forWake : undefined,
    log,
    canSend: ownsPidFile,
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
    excludePids: ownPids,
    previousSeenAt: before,
    env: process.env,
    readSent: (threadId) => sentByThread(threadId),
    lastReadAt: (bot, threadId) => lastReadAt(bot, threadId),
    hasSentLog: (bot) => existsSync(botSentLogPath(bot)),
    later: (ms, fn) => setTimeout(fn, ms),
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
  // The core gathers state writes for a moment (see schedulePersist): written before the pid record and on exit.
  flushState = () => core.flushPersist();
  dropExitFlush = flushStateOnExit(core);

  setInterval(() => {
    status.trackedThreads = core.stats.trackedThreads;
    status.notified = core.stats.notified;
    writeStatus({ heartbeat: true });
  }, HEARTBEAT_MS);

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
    alert: makeAuthAlert({ readConfig: () => readNotifyConfig(), deliver: deliverWake, log, dryRun, canSend: ownsPidFile }),
    onChange: () => {
      status.auth = authKeeper.status();
      writeStatus();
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
      if (unreachableSince !== null && Date.now() - unreachableSince > GIVE_UP_UNREACHABLE_MS) {
        log("exit-t3-unreachable", { minutes: Math.round((Date.now() - unreachableSince) / 60_000) });
        if (ownsPidFile()) {
          recordLastWatcher(status);
          try {
            unlinkSync(pidFile);
          } catch {
            /* ignore */
          }
        }
        process.exit(0);
      }
    }
    status.trackedThreads = core.stats.trackedThreads;
    status.notified = core.stats.notified;
    writeStatus();
  };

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
  await new Promise(() => {});
}
