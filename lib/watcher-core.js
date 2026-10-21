import { findBotConfig, notifyUserName } from "./notify-config.js";
import { deriveNotifyState, isShellThreadSettled, planNotifications } from "./notify-state.js";
import { classifyNewUserMessages, HELD_STATES, STEPPED_IN_STATUS } from "./takeover.js";

/** Delivery rounds (each = postNotify's own short retries) before a state is given up on. */
export const MAX_DELIVERY_ROUNDS = 3;
/** Wait before looking again at a user message the projection did not show yet. */
export const USER_RECHECK_MS = 5_000;
/** Wait before retrying a stepped-in wake whose delivery rounds all failed. */
export const STEPPED_IN_BACKOFF_MS = 5 * 60_000;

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
 *
 * Takeover detection (on when `fetchProjection` is given): a new user message in a bot's thread
 * that no bot sent and that answers nothing pending means the user stepped in. The bot is woken
 * once (`user-stepped-in`) and its notifications for that thread are held (states recorded, not
 * sent) until it hands the thread back. See lib/takeover.js.
 * @param {(threadId: string) => Promise<object>} [deps.fetchProjection]
 * @param {(threadId: string) => { messages: Map<string, string> }} [deps.readSent]
 * @param {() => { threads: Record<string, object> }} [deps.readTakeovers]
 * @param {(threadId: string, fn: (prev: object | null) => object | null) => void} [deps.updateTakeover]
 * @param {(bot: string) => boolean} [deps.hasSentLog] false: the bot's t3bot records nothing it sends
 * @param {(ms: number, fn: () => void) => void} [deps.later] schedule a re-check (the process passes setTimeout)
 * @param {() => number} [deps.now]
 */
export function createWatcherCore(deps) {
  const { state, persist, readTracked, readConfig, post, log } = deps;
  const canSend = deps.canSend ?? (() => true);
  const dryRun = Boolean(deps.dryRun);
  const takeoverOn = typeof deps.fetchProjection === "function";
  const nowMs = () => (deps.now ? deps.now() : Date.now());
  state.userSeen ??= {};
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
    const takeovers = takeoverOn ? scanUserMessages(tracked, config) : {};
    const { send, record: recorded } = planNotifications({
      tracked,
      liveById,
      state,
      baseline: baselinePending,
      notBefore: state.createdAt,
      isConfigured: (bot) => dryRun || Boolean(findBotConfig(config, bot)),
      hold: (threadId) =>
        userChecks.has(threadId) || userCheckRetry.has(threadId) ? "checking" : HELD_STATES.has(takeovers[threadId]?.state) ? "paused" : null,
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
    const handedAt = Date.parse(entry?.at ?? "");
    const derived = deriveNotifyState(live);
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
      return false;
    };
    if (settledNow()) return Promise.resolve();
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
      // Again just before the POST: the rest of a stream chunk (e.g. completion, then settle) is
      // applied between deliver() and this microtask.
      .then(() => (settledNow() ? null : post(entry, item.payload)))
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
          recordUnlessHandedBack({ ...base, at: new Date().toISOString(), outcome: res.ok ? "notified" : `rejected-${res.status}` });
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
