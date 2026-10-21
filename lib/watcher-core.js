import { findBotConfig } from "./notify-config.js";
import { deriveNotifyState, planNotifications } from "./notify-state.js";

/** Delivery rounds (each = postNotify's own short retries) before a state is given up on. */
export const MAX_DELIVERY_ROUNDS = 3;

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
 */
export function createWatcherCore(deps) {
  const { state, persist, readTracked, readConfig, post, log } = deps;
  const canSend = deps.canSend ?? (() => true);
  const dryRun = Boolean(deps.dryRun);
  const liveById = new Map();
  const inFlight = new Set();
  /** threadId -> newest item planned while that thread's delivery was in flight */
  const queued = new Map();
  /** threadId -> sequence of the version in liveById (or of its removal) */
  const seqById = new Map();
  const failedRounds = new Map();
  let baselinePending = Boolean(deps.baseline);
  let haveSnapshot = false;
  const stats = { trackedThreads: 0, notified: 0 };

  const seqOf = (v) => (v !== null && v !== undefined && Number.isFinite(Number(v)) ? Number(v) : -Infinity);
  /** @returns {boolean} false when a newer version (or removal) is already known */
  const put = (thread, seq) => {
    if ((seqById.get(thread.id) ?? -Infinity) > seq) return false;
    liveById.set(thread.id, thread);
    seqById.set(thread.id, seq);
    return true;
  };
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
        const derived = deriveNotifyState(item.thread);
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
  function evaluate() {
    if (!haveSnapshot) return Promise.resolve();
    const tracked = readTracked();
    stats.trackedThreads = tracked.length;
    const config = readConfig();
    const { send, record: recorded } = planNotifications({
      tracked,
      liveById,
      state,
      baseline: baselinePending,
      notBefore: state.createdAt,
      isConfigured: (bot) => dryRun || Boolean(findBotConfig(config, bot)),
    });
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
    const pending = [];
    for (const item of send) {
      if (inFlight.has(item.threadId)) queued.set(item.threadId, item);
      else pending.push(item);
    }
    if (pending.length && !canSend()) {
      log("send-skipped-not-owner", { count: pending.length });
      return Promise.resolve();
    }
    return Promise.all(pending.map(deliver)).then(() => {});
  }

  function deliver(item) {
    const base = { bot: item.bot, key: item.key, status: item.payload.status };
    if (dryRun) {
      log("notify-dry-run", { payload: item.payload });
      record(item.threadId, { ...base, at: new Date().toISOString(), outcome: "dry-run" });
      stats.notified++;
      return Promise.resolve();
    }
    inFlight.add(item.threadId);
    const flightKey = `${item.threadId}|${item.key}`;
    const entry = findBotConfig(readConfig(), item.bot);
    return Promise.resolve()
      .then(() => post(entry, item.payload))
      .catch((e) => ({ ok: false, attempts: 0, error: e?.message ?? String(e) }))
      .then((res) => {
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
          record(item.threadId, { ...base, at: new Date().toISOString(), outcome: res.ok ? "notified" : `rejected-${res.status}` });
          if (res.ok) stats.notified++;
          return;
        }
        const rounds = (failedRounds.get(flightKey) ?? 0) + 1;
        if (rounds >= MAX_DELIVERY_ROUNDS) {
          failedRounds.delete(flightKey);
          log("notify-gave-up", { bot: item.bot, threadId: item.threadId, status: item.payload.status, rounds });
          record(item.threadId, { ...base, at: new Date().toISOString(), outcome: "failed" });
        } else {
          // Left unrecorded: the next poll retries.
          failedRounds.set(flightKey, rounds);
        }
      })
      .finally(() => {
        inFlight.delete(item.threadId);
      })
      .then(() => {
        const next = queued.get(item.threadId);
        queued.delete(item.threadId);
        if (next && next.key !== item.key && state.threads[item.threadId]?.key !== next.key) {
          // Reached while this delivery ran: send it even if the thread has moved on since.
          if (!canSend()) {
            log("send-skipped-not-owner", { count: 1 });
            return;
          }
          return deliver(next);
        }
        // The thread may have moved on while this delivery ran.
        const live = liveById.get(item.threadId);
        const derived = live ? deriveNotifyState(live) : null;
        if (derived && state.threads[item.threadId]?.key !== derived.key && derived.key !== item.key) {
          return evaluate();
        }
      });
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
