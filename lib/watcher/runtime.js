/**
 * The running watcher process (`watch --run`): claims the pid file and runs one lane (lane.js: a core, the
 * poll loop and the stream) per backend with tracked threads, the selected backend's always.
 */
import { existsSync, unlinkSync } from "node:fs";
import path from "node:path";
import { redactedError } from "../redact.js";
import { dataDir, dryRunWatchDir, watcherPidPath, watcherSpawnLockPath } from "../paths.js";
import { findBackend, openWorker } from "../backend/index.js";
import { DEFAULT_BACKEND } from "../backend/default.js";
import { trackedThreads } from "../state/thread-store.js";
import { ensureThreadStore } from "../state/thread-store-migrate.js";
import { autoUpdateSettings, readSettings } from "../state/settings.js";
import { startTray } from "../tray/index.js";
import { makeLogger } from "./logger.js";
import { createAutoUpdater, createSelfUpdater, spawnRestarter, takeUpdateHandoff } from "./self-update.js";
import { createMergeWatch } from "./merge-watch.js";
import { createHeldLaunchWatch } from "./held-launch-watch.js";
import { createOverlapWatch } from "./overlap-watch.js";
import { readNotifyConfig } from "../state/notify-config.js";
import { deliverWake } from "../notify-send.js";
import { createLane, createLaneSet } from "./lane.js";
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
  seenByBackend,
  STOP_CHECK_MS,
  stopWatcher,
  watcherLiveness,
} from "./supervisor.js";
import { sleep } from "../timeouts.js";

const HEARTBEAT_MS = 15_000;
const OWNERSHIP_SETTLE_MS = 1500;

/**
 * Long-running watcher loop (`grokbot-dispatcher watch --run [--dry-run]`). Everything it reads from or sends to
 * the worker side goes through each backend's `events` capability (lib/backend/; lane.js). The selected
 * backend's lane always runs, and its backend unreachable for GIVE_UP_UNREACHABLE_MS (lane.js) ends the
 * watcher, so the next command starts a fresh one (not while it refuses the key: see auth-keeper.js). Each
 * other backend gets a lane once one of its threads is tracked (checked on every heartbeat).
 */
export async function runWatcher({ dryRun = false } = {}) {
  const log = makeLogger();
  // The selected backend, on any bot's session: one watcher serves every bot. A failed request drops it
  // (reset), so the next one reads the session again.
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
    // The selected backend, which the stream, poll, error and auth fields are about; left out for the default one.
    ...(worker.backend !== DEFAULT_BACKEND ? { backend: worker.backend } : {}),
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
    // The tray's Update (self-update.js): its state and what the tray says; null until one runs.
    update: null,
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
  /** False while a merge-result wake POST is in flight and about to record itself delivered. */
  let canExit = () => true;
  const writeStatusFile = makeStatusWriter(pidFile, { beforeWrite: () => flushState() });
  const writeStatus = ({ heartbeat = false } = {}) => {
    if (claimed) {
      if (!existsSync(pidFile)) {
        if (!canExit()) return;
        log("exit-stopped");
        process.exit(0);
      }
      const info = readPidFile();
      if (!info) return; // caught mid-write: skip this write
      if (info.pid !== process.pid) {
        if (!canExit()) return;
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
  await sleep(OWNERSHIP_SETTLE_MS);
  if (!ownsPidFile()) {
    log("exit-lost-lock");
    return;
  }
  claimed = true;
  // `watch --stop` and a replacing start remove the pid file and wait for this exit (see endWatcher).
  exitWhenStopped({ pidFile, log, canExit: () => canExit() });

  // A restart for the tray's Update: this watcher says what it was for.
  takeUpdateHandoff()
    .then((update) => {
      if (!update) return;
      status.update = update;
      log("update-restarted", { to: update.to });
      writeStatus();
    })
    .catch((e) => log("update-handoff-failed", { error: redactedError(e) }));
  const selfUpdate = createSelfUpdater({ status, writeStatus: () => writeStatus(), log }, { isStale: () => codeStamp() !== stamp });

  // The tray icon (lib/tray/): shows the watcher runs and lets the user update or stop it. Killed when the watcher exits.
  const tray = startTray({
    dryRun,
    settings: readSettings(),
    dataDir: dataDir(),
    log,
    onChange: (t) => {
      status.tray = t;
      writeStatus();
    },
    update: () => selfUpdate.run(),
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

  // What older versions kept in their own thread files moves into the thread store (once; a no-op after).
  try {
    const migrated = ensureThreadStore();
    if (migrated) log("thread-store-migrated", { sources: migrated.sources, added: migrated.added, active: migrated.active, settled: migrated.settled, backup: migrated.backup });
  } catch (e) {
    log("thread-store-migrate-failed", { error: redactedError(e) });
  }
  const lastWatcher = readLastWatcher();
  // The watcher this one follows: stopped (`watch --stop` kept its record), or killed (its pid file is left).
  const previous = existing?.pid !== process.pid ? existing : null;
  const ownPids = () =>
    [process.pid, readPidFile()?.pid, readPidFile({ pidFile: path.join(dryRunWatchDir(), "watch.pid.json") })?.pid].filter(Number.isInteger);
  // Not when a successor has taken the pid file (a missing one is `watch --stop`: still this watcher's to write).
  const ownsState = () => {
    const info = readPidFile();
    return !info || info.pid === process.pid;
  };

  /** The pid record's counts are every lane's; a lane besides the primary one also has its own under `backends`. */
  const countLanes = () => {
    let trackedThreads = 0;
    let notified = 0;
    for (const lane of laneSet.lanes.values()) {
      trackedThreads += lane.core.stats.trackedThreads;
      notified += lane.core.stats.notified;
      if (!lane.primary) Object.assign(status.backends[lane.backend], { trackedThreads: lane.core.stats.trackedThreads, notified: lane.core.stats.notified });
    }
    status.trackedThreads = trackedThreads;
    status.notified = notified;
  };
  const report = () => {
    countLanes();
    writeStatus();
  };
  const giveUp = (minutes) => {
    log("exit-t3-unreachable", { minutes });
    if (ownsPidFile()) {
      recordLastWatcher(status);
      try {
        unlinkSync(pidFile);
      } catch {
        /* ignore */
      }
    }
    process.exit(0);
  };
  // merge-when-green's queued merges (lib/repo/merge-queue.js): never in a dry run, which must not merge anything.
  // Built before lanes so each lane's core receives `mergeWatch.forCore` to fold succeeded merges into final wakes.
  let laneSet = null;
  let mergeWatch = null;
  if (!dryRun) {
    mergeWatch = createMergeWatch({
      log,
      canSend: ownsPidFile,
      readConfig: () => readNotifyConfig(),
      deliver: deliverWake,
      restart: () => spawnRestarter(),
      lanes: () => (laneSet ? [...laneSet.lanes.values()] : []),
    });
    canExit = () => !mergeWatch.delivering();
  }

  /** One backend's lane (lane.js); the primary one keeps the pid record's own fields, any other its entry under `backends`. */
  const openLane = (laneWorker, { lateStart }) => {
    const name = laneWorker.backend;
    const primary = laneWorker === worker;
    let laneStatus = status;
    if (!primary) {
      status.backends ??= {};
      laneStatus = status.backends[name] = { stream: "connecting", lastEventAt: null, lastPollAt: null, lastError: null, auth: null, trackedThreads: 0, notified: 0 };
    }
    return createLane({
      worker: laneWorker,
      primary,
      status: laneStatus,
      report,
      readTracked: () => trackedThreads(),
      lateStart,
      startedAt,
      previousSeenAt: previousSeenAt(seenByBackend(previous, name), seenByBackend(lastWatcher, name)),
      // The primary lane logs as the watcher always did; another lane's lines name its backend.
      log: primary ? log : (event, fields = {}) => log(event, { backend: name, ...fields }),
      canSend: ownsPidFile,
      ownsState,
      excludePids: ownPids,
      onGiveUp: giveUp,
      dryRun,
      mergeWake: mergeWatch?.forCoreFor?.(name) ?? null,
    });
  };
  laneSet = createLaneSet({
    primary: worker,
    openLane,
    workerFor: (name) => {
      const backend = findBackend(name);
      return backend ? openWorker({ backend }) : null;
    },
    log,
  });
  /** Lanes for the backends of the tracked threads that have none yet. */
  const addTrackedLanes = ({ lateStart }) => {
    try {
      return laneSet.addFor(trackedThreads(), { lateStart });
    } catch (e) {
      log("tracked-read-failed", { error: redactedError(e) });
      return [];
    }
  };
  const startLane = (lane) =>
    lane.start().catch((e) => log("lane-start-failed", { backend: lane.backend, error: redactedError(e) }));

  const others = addTrackedLanes({ lateStart: false });
  // The cores gather state writes for a moment (see schedulePersist): written before the pid record and on exit.
  flushState = () => {
    for (const lane of laneSet.lanes.values()) lane.core.flushPersist();
  };
  dropExitFlush = flushStateOnExit({ flushPersist: () => flushState() });

  setInterval(() => {
    countLanes();
    writeStatus({ heartbeat: true });
    // A backend whose first thread was launched since: its lane starts now.
    for (const lane of addTrackedLanes({ lateStart: true })) startLane(lane);
  }, HEARTBEAT_MS);

  let heldLaunchWatch = null;
  if (!dryRun) {
    if (mergeWatch) mergeWatch.start();
    heldLaunchWatch = createHeldLaunchWatch({
      log,
      canSend: ownsPidFile,
      readConfig: () => readNotifyConfig(),
      readSettings: () => readSettings(),
      deliver: deliverWake,
      openWorker: ({ bot, backend }) => openWorker({ bot, ...(backend ? { backend: findBackend(backend) } : {}) }),
    });
    heldLaunchWatch.start();
    createOverlapWatch({ log, canSend: ownsPidFile, readConfig: () => readNotifyConfig(), deliver: deliverWake }).start();
  }

  // The auto-update (self-update.js): a newer main merged elsewhere (on the other computer) reaches this install while
  // the watcher is idle. Never in a dry run. The setting is read when the watcher starts (interval) and on each check.
  if (!dryRun) {
    const { everyMs } = autoUpdateSettings(readSettings());
    const isIdle = () => ownsPidFile() && !mergeWatch?.busy() && !heldLaunchWatch?.busy() && [...laneSet.lanes.values()].every((lane) => lane.core.idle());
    createAutoUpdater({
      // Idle is asked again once the fetch is done, right before the restart.
      update: () => selfUpdate.run({ auto: true, isIdle }),
      isIdle,
      enabled: () => autoUpdateSettings(readSettings()).enabled,
      everyMs,
      log,
    }).start();
  }

  await Promise.all([laneSet.primary.start(), ...others.map(startLane)]);
  await new Promise(() => {});
}
