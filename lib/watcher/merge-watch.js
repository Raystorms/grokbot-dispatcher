/**
 * The watcher's side of `merge-when-green` (lib/repo/merge-queue.js): about once a minute it moves each queued merge
 * on (advanceMerge), claims delivery before POSTing so overlapping watchers or restarts never double-send, and delivers
 * each finished one's single `merge-result` wake to the bot that queued it (or folds a succeeded merge into the owning
 * thread's final/completed wake via `forCore`, never when the merge failed), then drops it and records the merge as
 * delivered. A merge that asked for `--restart-watcher` restarts this watcher once its wake is out, through the same
 * detached `watch --restart` the tray's Update uses (stopping the pass so later entries aren't started mid-restart). A
 * dry-run watcher never runs it (it would merge for real); only the watcher that owns the pid file does (`canSend`).
 */
import { randomUUID } from "node:crypto";
import { redactedError, redactSecrets } from "../redact.js";
import { toWake } from "../wake/format.js";
import { findBotConfig } from "../state/notify-config.js";
import { isShellThreadSettled } from "./core/planning.js";
import {
  advanceMerge,
  claimDelivery,
  claimMergeForThread,
  markFoldWait,
  mergeThreadsOf,
  pendingMergeForThread,
  readPendingMerges,
  wakeDelivered,
  wakeFailed,
} from "../repo/merge-queue.js";

export const MERGE_PASS_MS = 60_000;
/** How long a succeeded merge waits for the owning thread's final/completed wake to fold it before going out alone. */
export const MERGE_FOLD_WAIT_MS = 15_000;
/** How long a thread's final/completed wake waits for an in-progress merge to finish before going out without it. */
export const MERGE_HOLD_MS = 30_000;

/**
 * @param {{ log: Function, canSend: () => boolean, readConfig: () => object, deliver: Function, restart: () => Promise<number>,
 *   lanes?: () => object[], everyMs?: number, foldWaitMs?: number, mergeHoldMs?: number, later?: Function }} opts
 * @returns {{ pass: () => Promise<void>, checkKey: (key: string) => Promise<void>, busy: () => boolean, delivering: () => boolean, forCore: object, start: () => void }}
 */
export function createMergeWatch(
  {
    log,
    canSend,
    readConfig,
    deliver,
    restart,
    lanes = () => [],
    everyMs = MERGE_PASS_MS,
    foldWaitMs = MERGE_FOLD_WAIT_MS,
    mergeHoldMs = MERGE_HOLD_MS,
    later = (ms, fn) => setTimeout(fn, ms),
  },
  deps = {},
) {
  const ownerId = deps.ownerId ?? `${deps.pid ?? process.pid}:${randomUUID()}`;
  const nowMs = () => (deps.now ? deps.now() : Date.now());
  let running = null;
  let inFlightDelivery = 0;
  /** key -> Promise for an active `one(key)` call (shared by `pass` and `checkKey` so a key never runs concurrently) */
  const activeKeys = new Map();
  /** key -> Set<threadId> of settled threads waiting on this key's on-demand check to finish */
  const pendingSettleChecks = new Map();
  /** key -> deadline (ms) a fold-wait re-check is scheduled for */
  const foldTimers = new Map();
  /** `${threadId}|${key}` -> ms when the thread's wake first deferred waiting on that merge */
  const holdStarts = new Map();
  /** threadId -> Set<key> already checked on a settle (stays `waiting`: don't re-check in a loop) */
  const checkedSettles = new Map();

  function scheduleFoldRecheck(key, dueMs) {
    if (!(dueMs > nowMs()) || foldTimers.get(key) === dueMs) return;
    foldTimers.set(key, dueMs);
    later(Math.max(50, dueMs - nowMs() + 50), () => {
      if (foldTimers.get(key) === dueMs) foldTimers.delete(key);
      void pass();
    });
  }

  function notifyLanes() {
    for (const lane of lanes()) {
      try {
        void lane?.core?.evaluate?.();
      } catch {
        /* ignore */
      }
    }
  }

  function findingPendingLane(entry) {
    const allLanes = lanes();
    if (!allLanes.length) return null;
    const candidates = mergeThreadsOf(entry, deps);
    if (!candidates.length) return null;
    return allLanes.find((l) => typeof l?.core?.willWakeThread === "function" && candidates.some((tid) => l.core.willWakeThread(tid, entry.bot))) ?? null;
  }

  async function runRestart(fields) {
    log("merge-restart-watcher", fields);
    await restart().catch((e) => log("merge-restart-failed", { error: redactedError(e) }));
  }

  async function one(key) {
    if (!canSend()) return "stopped";
    const step = await advanceMerge(key, { ...deps, log, canSend, ownerId });
    if (step?.state !== "wake") return "done";
    let { entry, payload } = step;
    // A succeeded merge (`outcome: "merged"`): if the owning thread is about to send a final/completed wake, let that
    // wake fold `merge` into itself instead of sending two wakes. Never fold a failed or non-merged outcome.
    if (payload.merge.outcome === "merged") {
      const pendingLane = findingPendingLane(entry);
      if (pendingLane) {
        const untilIso = entry.foldWaitUntil ?? new Date(nowMs() + foldWaitMs).toISOString();
        entry = markFoldWait(entry, untilIso, deps);
        const untilMs = Date.parse(entry.foldWaitUntil ?? untilIso);
        if (Number.isFinite(untilMs) && nowMs() < untilMs) {
          scheduleFoldRecheck(key, untilMs);
          void pendingLane.core.evaluate?.();
          return "folded-wait";
        }
      }
    }
    const target = findBotConfig(readConfig(), entry.bot);
    if (!canSend()) return "stopped";
    const fields = { bot: entry.bot, pr: entry.pr, repo: entry.repo, outcome: payload.merge.outcome, ...(payload.merge.reason ? { reason: payload.merge.reason } : {}) };
    if (!target) {
      const dropped = wakeFailed(entry, { permanent: true }, deps);
      log("merge-wake-failed", { ...fields, error: "the bot has no webhook set (notify.json)", dropped });
      return "done";
    }
    // Atomically claim before POSTing: prevents a second overlapping watcher or a concurrent thread wake from also sending.
    const claimed = claimDelivery(entry, { ownerId, via: "merge-result" }, deps);
    if (!claimed) return "done";
    if (claimed.alreadyDelivered) {
      log("merge-wake-suppressed", { ...fields, reason: "already-delivered" });
      return "done";
    }
    let res;
    inFlightDelivery++;
    try {
      res = await deliver(target, toWake(claimed.payload));
    } finally {
      inFlightDelivery--;
    }
    if (res?.ok) {
      wakeDelivered(claimed.entry, { ...deps, via: "merge-result" });
      log("merge-wake-sent", { ...fields, attempts: res.attempts });
    } else {
      const dropped = wakeFailed(claimed.entry, { permanent: Boolean(res?.permanent) }, deps);
      log("merge-wake-failed", { ...fields, error: redactSecrets(String(res?.error ?? "delivery failed")), dropped });
      if (!dropped) return "done";
    }
    if (claimed.payload.merge.restartWatcher) {
      await runRestart(fields);
      return "restarting";
    }
    return "done";
  }

  /** Run `one(key)` serialized per key so `pass()` and on-demand `checkKey(key)` never race each other. */
  function runKey(key) {
    if (activeKeys.has(key)) return activeKeys.get(key);
    const p = (async () => {
      try {
        return await one(key);
      } catch (e) {
        log("merge-pass-failed", { key, error: redactedError(e) });
        return "error";
      }
    })().finally(() => {
      activeKeys.delete(key);
      const waiting = pendingSettleChecks.get(key);
      if (waiting) {
        for (const tid of waiting) {
          let set = checkedSettles.get(tid);
          if (!set) checkedSettles.set(tid, (set = new Set()));
          set.add(key);
        }
        pendingSettleChecks.delete(key);
        notifyLanes();
      }
    });
    activeKeys.set(key, p);
    return p;
  }

  /** Advance one entry now (kicked when a thread settles while its merge is `waiting`), notifying lanes once done. */
  async function checkKey(key, settledThreadId = null) {
    if (settledThreadId) {
      let set = pendingSettleChecks.get(key);
      if (!set) pendingSettleChecks.set(key, (set = new Set()));
      set.add(settledThreadId);
    }
    await runKey(key);
    if (!settledThreadId) notifyLanes();
  }

  async function pass() {
    if (running) return running;
    running = (async () => {
      let keys;
      try {
        keys = Object.keys(readPendingMerges(deps));
      } catch (e) {
        log("merge-queue-read-failed", { error: redactedError(e) });
        return;
      }
      for (const key of keys) {
        if (!canSend()) return;
        const outcome = await runKey(key);
        // A restart was spawned: stop processing further entries so the successor handles them cleanly.
        if (outcome === "restarting") return;
      }
    })().finally(() => {
      running = null;
      if (holdStarts.size) notifyLanes();
    });
    return running;
  }

  /** Bridge passed into each lane's watcher core (`deps.mergeWake`) to coordinate folding without importing repo code. */
  const forCore = {
    defers(item, { live, prUrls = [] } = {}) {
      if (!item || !(item.final || item.payload?.status === "completed")) return null;
      const pending = pendingMergeForThread(
        { threadId: item.threadId, bot: item.bot, prUrls, settled: Boolean(live && isShellThreadSettled(live)) },
        deps,
      );
      if (!pending || pending.state === "ready") {
        if (pending?.key) holdStarts.delete(`${item.threadId}|${pending.key}`);
        return null;
      }
      const holdKey = `${item.threadId}|${pending.key}`;
      if (pending.state === "waiting-settled") {
        if (checkedSettles.get(item.threadId)?.has(pending.key)) return null;
        const started = holdStarts.get(holdKey) ?? nowMs();
        if (!holdStarts.has(holdKey)) holdStarts.set(holdKey, started);
        if (nowMs() - started >= mergeHoldMs) {
          holdStarts.delete(holdKey);
          return null;
        }
        // Kick an immediate check of the PR on GitHub instead of waiting up to 60 s for the next merge-watch pass.
        void checkKey(pending.key, item.threadId);
        return { untilMs: started + mergeHoldMs };
      }
      // `in-progress` (merging / merged / finishing): wait briefly so the succeeded merge folds into this wake.
      const started = holdStarts.get(holdKey) ?? nowMs();
      if (!holdStarts.has(holdKey)) holdStarts.set(holdKey, started);
      if (nowMs() - started >= mergeHoldMs) {
        holdStarts.delete(holdKey);
        return null;
      }
      return { untilMs: started + mergeHoldMs };
    },
    claimForThread(threadId, bot, payload, recordedPrUrls = []) {
      const prUrls = [...(payload?.result?.prUrls ?? []), ...(recordedPrUrls ?? [])];
      const claimed = claimMergeForThread({ threadId, bot, prUrls }, { ownerId }, deps);
      if (claimed) inFlightDelivery++;
      return claimed;
    },
    delivered(claimed) {
      if (!claimed) return;
      inFlightDelivery = Math.max(0, inFlightDelivery - 1);
      wakeDelivered(claimed.entry, { ...deps, via: "folded-wake" });
      const e = claimed.entry;
      const fields = { bot: e.bot, threadId: e.deliveringThread ?? null, pr: e.pr, repo: e.repo, outcome: claimed.merge.outcome };
      log("merge-wake-folded", fields);
      if (claimed.merge.restartWatcher) void runRestart(fields);
    },
    failed(claimed, { permanent = false } = {}) {
      if (!claimed) return;
      inFlightDelivery = Math.max(0, inFlightDelivery - 1);
      // Release back to `done` without burning a standalone try unless the bot's webhook permanently failed.
      wakeFailed(claimed.entry, { permanent, countTry: false }, deps);
      if (!permanent) void pass();
    },
    holding() {
      return holdStarts.size > 0;
    },
    prune(gone) {
      for (const k of [...holdStarts.keys()]) if (gone(k.slice(0, k.indexOf("|")))) holdStarts.delete(k);
      for (const id of [...checkedSettles.keys()]) if (gone(id)) checkedSettles.delete(id);
    },
  };

  return {
    pass,
    checkKey,
    /** A pass, on-demand check, delivery, or fold-wait is under way: the auto-update waits for it. */
    busy: () => running !== null || activeKeys.size > 0 || inFlightDelivery > 0 || foldTimers.size > 0,
    /** An HTTP wake POST (standalone or folded) is in flight and about to record itself delivered: cooperative stop waits. */
    delivering: () => inFlightDelivery > 0,
    forCore,
    /** A pass now, then one every `everyMs` after the last ended. */
    start() {
      const tick = () => pass().finally(() => later(everyMs, tick));
      tick();
    },
  };
}
