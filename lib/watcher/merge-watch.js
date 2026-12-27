// Over 400 lines: one pass moves each queued merge on, claims and delivers its wake (alone, held for its group, or
// folded into its thread's wake) and restarts the watcher when asked, all sharing the pass's holds, timers and lanes.
/**
 * The watcher's side of `merge-when-green` (lib/repo/merge-queue.js): about once a minute it moves each queued merge on
 * (advanceMerge, lib/repo/merge-advance.js), claims delivery before POSTing so overlapping watchers or restarts never
 * double-send, and delivers each finished one's single `merge-result` wake to the bot that queued it (or folds a
 * succeeded merge into the owning thread's final/completed wake via `forCore`, never when the merge failed), then drops
 * it and records the merge as delivered. A succeeded merge of a thread in a wake group whose bot folds group merges (its
 * wake policy's `groupMerges`) is held while the group still works, holds a member's wake or has other merges unfinished
 * (log: `merge-wake-group-held`), at most the group hold cap; the group's next wake then carries it (`merges`), or, when
 * no member's wake is left to come, one `merge-result` goes out with every finished merge of the group in `merges` (log:
 * `merge-wake-group-sent`). A merge that asked for `--restart-watcher` restarts this watcher once its wake is out,
 * through the same detached `watch --restart` the tray's Update uses (stopping the pass so later entries aren't started
 * mid-restart). A dry-run watcher never runs it (it would merge for real); only the watcher that owns the pid file does
 * (`canSend`).
 */
import { randomUUID } from "node:crypto";
import { redactedError, redactSecrets } from "../redact.js";
import { answerField } from "../notify-send.js";
import { toWake } from "../wake/format.js";
import { findBotConfig } from "../state/notify-config.js";
import { connectorType, getNotifier } from "../notifiers/index.js";
import { isShellThreadSettled } from "../shell-thread.js";
import { advanceMerge } from "../repo/merge-advance.js";
import { keyOf } from "../repo/merge-entry.js";
import { markFoldWait, markGroupWait, mergeInProgressForThread, mergeOwedForThread, mergeReportsFor, mergesForThreads, mergeThreadsOf, mergeUnfinished, pendingMergeForThread } from "../repo/merge-queue.js";
import { claimDelivery, claimMergeForThread, readPendingMerges, wakeDelivered, wakeFailed } from "../repo/merge-store.js";
import { singleFlight } from "./single-flight.js";

const MERGE_PASS_MS = 60_000;
/** How long a succeeded merge waits for a busy thread's wake to fold it before going out alone. */
const MERGE_FOLD_WAIT_MS = 15_000;
/** Safety ceiling for waiting on a core-predicted pending foldable wake so a stuck prediction can never starve a merge wake. */
const MERGE_FOLD_PENDING_MAX_MS = 120_000;
/** How long a thread's final/completed wake waits for an in-progress merge to finish before going out without it. */
const MERGE_HOLD_MS = 30_000;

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
  /**
   * The merge queue read once per synchronous stretch: a core's group checks ask about every member on every wake, and
   * nothing in that stretch writes the queue. Read again on the next tick.
   */
  let snapshot = null;
  const queueSnapshot = () => {
    if (!snapshot) {
      snapshot = readPendingMerges(deps);
      queueMicrotask(() => (snapshot = null));
    }
    return snapshot;
  };
  const nowMs = () => (deps.now ? deps.now() : Date.now());
  let inFlightDelivery = 0;
  /** key -> Promise for an active `one(key)` call (shared by `pass` and `checkKey` so a key never runs concurrently) */
  const activeKeys = new Map();
  /** key -> Map<string, { laneId: string, threadId: string }> of settled threads waiting on this key's on-demand check */
  const pendingSettleChecks = new Map();
  /** key -> deadline (ms) a fold-wait re-check is scheduled for */
  const foldTimers = new Map();
  /** `${laneId}|${threadId}|${key}` -> `{ laneId, threadId, key, started }` when a thread's wake deferred on a merge */
  const holdStarts = new Map();
  /** `${laneId}|${threadId}` -> `{ laneId, threadId, keys: Set<string> }` already checked on a settle */
  const checkedSettles = new Map();

  function clearHoldsForThread(laneId, threadId) {
    for (const [k, h] of [...holdStarts.entries()]) {
      if (h.laneId === laneId && h.threadId === threadId) holdStarts.delete(k);
    }
  }

  function clearHoldsForKey(key) {
    let cleared = false;
    for (const [k, h] of [...holdStarts.entries()]) {
      if (h.key === key) {
        holdStarts.delete(k);
        cleared = true;
      }
    }
    return cleared;
  }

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
    let busyMatch = null;
    for (const lane of allLanes) {
      if (typeof lane?.core?.willWakeThread !== "function") continue;
      for (const tid of candidates) {
        const res = lane.core.willWakeThread(tid, entry.bot);
        if (res === "pending" || res === true) return { lane, kind: "pending" };
        if (res === "busy" && !busyMatch) busyMatch = { lane, kind: "busy" };
      }
    }
    return busyMatch;
  }

  /**
   * The wake group a merge's thread is in, when its bot folds group merges (a lane's core.mergeGroupOf): `{ name, members,
   * waiting, holdMs }`, else null.
   */
  function groupOfMerge(entry) {
    const ids = mergeThreadsOf(entry, deps);
    for (const lane of lanes()) {
      if (typeof lane?.core?.mergeGroupOf !== "function") continue;
      for (const tid of ids) {
        const g = lane.core.mergeGroupOf(tid, entry.bot);
        if (g) return { ...g, lane };
      }
    }
    return null;
  }

  /**
   * One wake for every finished, succeeded merge of a wake group (`claimedList`, claimed already): the first one's
   * `merge-result` with `merges` listing all of them and `group` naming the group. Each recorded delivered (or failed)
   * as its own wake would be.
   */
  async function deliverGroupMerges(claimedList, group, target, dedupes) {
    const [first] = claimedList;
    const payload = { ...first.payload, merges: claimedList.map((c) => c.payload.merge), group: { name: group.name } };
    const fields = { bot: first.entry.bot, group: group.name, prs: claimedList.map((c) => c.entry.pr) };
    let res;
    inFlightDelivery++;
    try {
      res = await deliver(target, toWake(payload), { atMostOnce: true, shouldStop: () => !canSend() });
    } finally {
      inFlightDelivery--;
    }
    if (res?.ok) {
      for (const c of claimedList) wakeDelivered(c.entry, { ...deps, via: "merge-result" });
      log("merge-wake-group-sent", { ...fields, attempts: res.attempts });
    } else if (res?.uncertain && (!dedupes || res?.permanent)) {
      for (const c of claimedList) wakeDelivered(c.entry, { ...deps, via: "uncertain" });
      log("merge-wake-uncertain", { ...fields, error: redactSecrets(String(res?.error ?? "uncertain delivery")) });
    } else if (res?.uncertain) {
      // A lost response on a deduping connector: the group's wake is retried whole, under the same delivery id (the
      // first merge's), so it is deduped if it landed and carries every merge if it didn't. The others wait for it.
      const [first, ...rest] = claimedList;
      const firstKey = keyOf(first.entry.repo, first.entry.pr);
      const groupRetry = { name: group.name, keys: rest.map((c) => keyOf(c.entry.repo, c.entry.pr)) };
      for (const c of rest) wakeFailed(c.entry, { permanent: false, countTry: false, standaloneOnly: true, heldBy: firstKey }, deps);
      const dropped = wakeFailed(first.entry, { permanent: false, countTry: canSend(), standaloneOnly: true, groupRetry }, deps);
      log("merge-wake-uncertain", { ...fields, error: redactSecrets(String(res?.error ?? "uncertain delivery")), retry: "group" });
      if (!dropped) return "done";
    } else {
      // Each is tried again on its own clock; once given up on, the restart below still runs.
      const dropped = claimedList.map((c) => wakeFailed(c.entry, { permanent: Boolean(res?.permanent), countTry: canSend() }, deps));
      log("merge-wake-failed", { ...fields, error: redactSecrets(String(res?.error ?? "delivery failed")), ...answerField(res), dropped: dropped.every(Boolean) });
      // A merge still to be retried restarts the watcher after its own wake; one given up on, now.
      if (!claimedList.some((c, i) => dropped[i] && c.payload.merge.restartWatcher)) return "done";
    }
    if (claimedList.some((c) => c.payload.merge.restartWatcher)) {
      await runRestart(fields);
      return "restarting";
    }
    return "done";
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
    // Part of a group wake whose response was lost: it goes out again inside that wake, while its first merge waits.
    if (entry.heldBy && readPendingMerges(deps)[entry.heldBy]?.groupRetry) return "group-wait";
    // A succeeded merge of a wake group's member: held while the group still works or merges, then out with the group's.
    const group = payload.merge.outcome === "merged" && !entry.standaloneOnly ? groupOfMerge(entry) : null;
    let siblings = [];
    if (group) {
      siblings = mergesForThreads({ threadIds: group.members, bot: entry.bot, exceptKey: key }, deps);
      const busy = group.waiting || siblings.some((s) => mergeUnfinished(s.entry));
      if (busy) {
        const untilIso = entry.groupWaitUntil ?? new Date(nowMs() + group.holdMs).toISOString();
        if (!entry.groupWaitUntil) {
          entry = markGroupWait(entry, untilIso, deps);
          log("merge-wake-group-held", { bot: entry.bot, pr: entry.pr, repo: entry.repo, group: group.name, until: untilIso });
        }
        const untilMs = Date.parse(entry.groupWaitUntil ?? untilIso);
        // Looked at again on the next pass (about a minute): no timer, so a long group hold never holds up an auto-update.
        if (Number.isFinite(untilMs) && nowMs() < untilMs) return "group-wait";
      }
    }
    // A succeeded merge (`outcome: "merged"`): if the owning thread is about to send a final/completed wake, let that
    // wake fold `merge` into itself instead of sending two wakes. Never fold a failed or non-merged outcome, or one
    // already pinned to standalone retries after an uncertain standalone attempt on a deduping connector.
    if (payload.merge.outcome === "merged" && !entry.standaloneOnly) {
      const pending = findingPendingLane(entry);
      if (pending) {
        const capMs = pending.kind === "pending" ? Math.max(foldWaitMs, MERGE_FOLD_PENDING_MAX_MS) : foldWaitMs;
        const untilIso = entry.foldWaitUntil ?? new Date(nowMs() + capMs).toISOString();
        entry = markFoldWait(entry, untilIso, deps);
        const untilMs = Date.parse(entry.foldWaitUntil ?? untilIso);
        if (Number.isFinite(untilMs) && nowMs() < untilMs) {
          scheduleFoldRecheck(key, pending.kind === "pending" ? Math.min(untilMs, nowMs() + foldWaitMs) : untilMs);
          void pending.lane.core.evaluate?.();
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
      if (dropped && payload.merge.restartWatcher) {
        await runRestart(fields);
        return "restarting";
      }
      return "done";
    }
    const dedupes = Boolean(getNotifier(connectorType(target))?.dedupesRetries);
    // Atomically claim before POSTing: prevents a second overlapping watcher or a concurrent thread wake from also sending.
    const claimed = claimDelivery(entry, { ownerId, via: "merge-result", dedupesRetries: dedupes }, deps);
    if (!claimed) return "done";
    if (claimed.alreadyDelivered) {
      log("merge-wake-suppressed", { ...fields, reason: "already-delivered" });
      return "done";
    }
    // A group wake retried whole (its response was lost): the merges it carried, under its delivery id.
    if (entry.groupRetry) {
      const more = entry.groupRetry.keys
        .map((k) => readPendingMerges(deps)[k])
        .filter((e) => e?.stage === "done" && e.heldBy === key)
        .map((e) => claimDelivery(e, { ownerId, via: "merge-result", dedupesRetries: dedupes }, deps))
        .filter((c) => c && !c.alreadyDelivered);
      if (more.length) return deliverGroupMerges([claimed, ...more], { name: entry.groupRetry.name }, target, dedupes);
    }
    // The group's other finished, succeeded merges go in the same wake.
    if (group) {
      const more = siblings
        .map((s) => readPendingMerges(deps)[s.key])
        .filter((e) => e?.stage === "done" && !e.standaloneOnly && e.outcome?.outcome === "merged")
        .map((e) => claimDelivery(e, { ownerId, via: "merge-result", dedupesRetries: dedupes }, deps))
        .filter((c) => c && !c.alreadyDelivered);
      if (more.length) return deliverGroupMerges([claimed, ...more], group, target, dedupes);
    }
    let res;
    inFlightDelivery++;
    try {
      res = await deliver(target, toWake(claimed.payload), { atMostOnce: true, shouldStop: () => !canSend() });
    } finally {
      inFlightDelivery--;
    }
    if (res?.ok) {
      wakeDelivered(claimed.entry, { ...deps, via: "merge-result" });
      log("merge-wake-sent", { ...fields, attempts: res.attempts });
    } else if (res?.uncertain && (!dedupes || res?.permanent)) {
      // The response was lost on a non-deduping connector (or a deduping retry later failed permanently): the earlier
      // POST may already have landed, so drop and record it rather than sending a duplicate.
      wakeDelivered(claimed.entry, { ...deps, via: "uncertain" });
      log("merge-wake-uncertain", { ...fields, error: redactSecrets(String(res?.error ?? "uncertain delivery")) });
    } else {
      // If a deduping connector had an uncertain standalone response, pin retries to standalone `merge-result` so a
      // later final wake cannot fold it under a different delivery ID.
      const dropped = wakeFailed(claimed.entry, { permanent: Boolean(res?.permanent), countTry: canSend(), standaloneOnly: Boolean(res?.uncertain && dedupes) }, deps);
      log("merge-wake-failed", { ...fields, error: redactSecrets(String(res?.error ?? "delivery failed")), ...answerField(res), dropped });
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
      let shouldNotify = false;
      const waiting = pendingSettleChecks.get(key);
      if (waiting) {
        for (const { laneId, threadId } of waiting.values()) {
          const ck = `${laneId}|${threadId}`;
          let entry = checkedSettles.get(ck);
          if (!entry) checkedSettles.set(ck, (entry = { laneId, threadId, keys: new Set() }));
          entry.keys.add(key);
        }
        pendingSettleChecks.delete(key);
        shouldNotify = true;
      }
      // Clear any holds for this key once its merge is no longer in progress (e.g. failed, cancelled, or delivered).
      let cur = null;
      try {
        cur = readPendingMerges(deps)[key] ?? null;
      } catch {
        /* ignore */
      }
      if (!cur || (cur.stage !== "waiting" && cur.stage !== "merging" && cur.stage !== "merged" && cur.stage !== "finishing")) {
        if (clearHoldsForKey(key)) shouldNotify = true;
      }
      if (shouldNotify) notifyLanes();
    });
    activeKeys.set(key, p);
    return p;
  }

  /** Advance one entry now (kicked when a thread settles while its merge is `waiting`), notifying lanes once done. */
  async function checkKey(key, settled = null) {
    if (settled) {
      const target = typeof settled === "string" ? { laneId: "default", threadId: settled } : settled;
      let map = pendingSettleChecks.get(key);
      if (!map) pendingSettleChecks.set(key, (map = new Map()));
      map.set(`${target.laneId}|${target.threadId}`, target);
    }
    await runKey(key);
    if (!settled) notifyLanes();
  }

  const passes = singleFlight(
    async () => {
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
    },
    () => {
      if (holdStarts.size) notifyLanes();
    },
  );
  const pass = passes.run;

  /** Build a lane-scoped bridge passed into a watcher core (`deps.mergeWake`) so lanes never prune each other's holds. */
  function forCoreFor(laneId = "default") {
    return {
      defers(item, { live, prUrls = [] } = {}) {
        if (!item || !(item.final || item.payload?.status === "completed")) return null;
        const pending = pendingMergeForThread(
          { threadId: item.threadId, bot: item.bot, prUrls, settled: Boolean(live && isShellThreadSettled(live)) },
          deps,
        );
        if (!pending || pending.state === "ready") {
          clearHoldsForThread(laneId, item.threadId);
          return null;
        }
        const holdKey = `${laneId}|${item.threadId}|${pending.key}`;
        if (pending.state === "waiting-settled") {
          if (checkedSettles.get(`${laneId}|${item.threadId}`)?.keys.has(pending.key)) {
            clearHoldsForThread(laneId, item.threadId);
            return null;
          }
          const existing = holdStarts.get(holdKey);
          const started = existing?.started ?? nowMs();
          if (!existing) holdStarts.set(holdKey, { laneId, threadId: item.threadId, key: pending.key, started });
          if (nowMs() - started >= mergeHoldMs) {
            holdStarts.delete(holdKey);
            return null;
          }
          // Kick an immediate check of the PR on GitHub instead of waiting up to 60 s for the next merge-watch pass.
          void checkKey(pending.key, { laneId, threadId: item.threadId });
          return { untilMs: started + mergeHoldMs };
        }
        // `in-progress` (`merging` / `merged` / `finishing`): wait so the succeeded merge folds into this wake.
        // Once the merge is confirmed (`merged` / `finishing`) and actively finishing, hold until `finishMerge`
        // completes rather than splitting into two wakes during a slow `--sync`.
        const existing = holdStarts.get(holdKey);
        const started = existing?.started ?? nowMs();
        if (!existing) holdStarts.set(holdKey, { laneId, threadId: item.threadId, key: pending.key, started });
        if ((pending.stage === "merged" || pending.stage === "finishing") && (pending.liveFinish || activeKeys.has(pending.key))) {
          return { untilMs: nowMs() + mergeHoldMs };
        }
        if (nowMs() - started >= mergeHoldMs) {
          holdStarts.delete(holdKey);
          return null;
        }
        return { untilMs: started + mergeHoldMs };
      },
      claimForThread(threadId, bot, payload, recordedPrUrls = []) {
        snapshot = null;
        const prUrls = [...(payload?.result?.prUrls ?? []), ...(recordedPrUrls ?? [])];
        const claimed = claimMergeForThread({ threadId, bot, prUrls }, { ownerId }, deps);
        if (claimed) inFlightDelivery++;
        return claimed;
      },
      /** Every finished, succeeded merge of `threadId` (a wake group's member) claimed for a group wake to carry. */
      claimAllForThread(threadId, bot, prUrls = []) {
        snapshot = null;
        const out = [];
        for (let i = 0; i < 10; i++) {
          const claimed = claimMergeForThread({ threadId, bot, prUrls }, { ownerId }, deps);
          if (!claimed) break;
          inFlightDelivery++;
          out.push(claimed);
        }
        return out;
      },
      /** `(threadId, bot)` has a queued merge not finished yet (its wake group waits for it). */
      inProgressFor(threadId, bot, prUrls = []) {
        return mergeInProgressForThread({ threadId, bot, prUrls, merges: queueSnapshot() }, deps);
      },
      /** `(threadId, bot)` has a queued merge still to report: unfinished, or finished (merged or not) and not yet delivered. */
      pendingFor(threadId, bot, prUrls = []) {
        return mergeOwedForThread({ threadId, bot, prUrls, merges: queueSnapshot() }, deps);
      },
      /** The succeeded merges of `threadId` (or of a PR of `prUrls`) that `bot` was told of (mergeReportsFor). */
      reportsFor: (threadId, bot, prUrls = []) => mergeReportsFor({ threadId, bot, prUrls }, deps),
      delivered(claimed) {
        snapshot = null;
        if (!claimed) return;
        inFlightDelivery = Math.max(0, inFlightDelivery - 1);
        wakeDelivered(claimed.entry, { ...deps, via: "folded-wake" });
        const e = claimed.entry;
        const fields = { bot: e.bot, threadId: e.deliveringThread ?? null, pr: e.pr, repo: e.repo, outcome: claimed.merge.outcome };
        log("merge-wake-folded", fields);
        if (claimed.merge.restartWatcher) void runRestart(fields);
      },
      failed(claimed, { permanent = false, uncertain = false } = {}) {
        snapshot = null;
        if (!claimed) return;
        inFlightDelivery = Math.max(0, inFlightDelivery - 1);
        if (uncertain) {
          // A folded wake timed out or lost its response: never release it to send a standalone `merge-result`
          // (which has no dedupe on GrokBot and a different delivery ID on OpenBot), and still honor `--restart-watcher`.
          const e = claimed.entry;
          const fields = { bot: e.bot, threadId: e.deliveringThread ?? null, pr: e.pr, repo: e.repo, outcome: claimed.merge.outcome };
          wakeDelivered(e, { ...deps, via: "folded-uncertain" });
          log("merge-wake-uncertain", fields);
          if (claimed.merge.restartWatcher) void runRestart(fields);
          return;
        }
        // Release back to `done` without burning a standalone try unless the bot's webhook permanently failed.
        wakeFailed(claimed.entry, { permanent, countTry: false }, deps);
        if (!permanent) void pass();
      },
      holding: () => holdStarts.values().some((h) => h.laneId === laneId),
      prune(gone) {
        for (const [k, h] of [...holdStarts.entries()]) if (h.laneId === laneId && gone(h.threadId)) holdStarts.delete(k);
        for (const [k, c] of [...checkedSettles.entries()]) if (c.laneId === laneId && gone(c.threadId)) checkedSettles.delete(k);
      },
    };
  }

  const forCore = forCoreFor("default");

  return {
    pass,
    checkKey,
    /** A pass, on-demand check, delivery, or fold-wait is under way: the auto-update waits for it. */
    busy: () => passes.busy() || activeKeys.size > 0 || inFlightDelivery > 0 || foldTimers.size > 0,
    /** An HTTP wake POST (standalone or folded) is in flight and about to record itself delivered: cooperative stop waits. */
    delivering: () => inFlightDelivery > 0,
    forCore,
    forCoreFor,
    /** A pass now, then one every `everyMs` after the last ended. */
    start() {
      const tick = () => pass().finally(() => later(everyMs, tick));
      tick();
    },
  };
}
