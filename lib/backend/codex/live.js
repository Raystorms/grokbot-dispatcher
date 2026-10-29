// Over 400 lines: following, looking at and letting go of the sessions share one connection and its per-session
// maps (subscribed, held, polled, releasing); split, each part would need the others' state.
import { redactSecrets } from "../../redact.js";
import { isRecord, readSessionRegistry } from "../../state/session-registry.js";
import { HELD_STATES, readTakeovers } from "../../state/takeover-store.js";
import { createSessionStream } from "../../sessions/session-feed.js";
import { connectDaemon } from "./daemon.js";
import { BACKEND, askKey, notificationEvents, report, requestEvents, resolvedEvents, sentBy, sessionRecordOf, turnsEvents } from "./feed.js";
import { noteRateLimitsPushed, noteRateLimitsRead } from "./usage.js";
import { releaseOnConn, setReleaseAfterTurn } from "./writer.js";

/**
 * The codex lane's live stream (`events.stream`): the shared session stream (lib/sessions/session-feed.js: the
 * hook inbox drained every second, changed sessions out as `thread.updated`) fed by one connection to the Codex
 * daemon. Following a thread live (`thread/resume`) loads it in the daemon, which then holds it (writer.js: the
 * ChatGPT app can't continue it meanwhile, and the daemon lets go of it only 30 minutes after its last client
 * left), so the connection follows a session live only while a turn may run in it: busy or waiting on an approval
 * in the registry, or a turn the daemon says runs, and never while the user has it (stepped in, taken over). It
 * never loads a thread itself: one the daemon hasn't loaded (the bot's own launch or send loads it) is only looked
 * at, so a thread the user runs in another app is never taken from that app. A
 * followed session's recent turns are read to catch up (resuming also brings back an approval still pending); from
 * then on what the daemon tells it is reported (feed.js); once the session is idle again it is no longer followed.
 * Every other session that isn't stopped is looked at every POLL_MS without loading it (`thread/read`, and its
 * recent turns when it changed): a turn the user ran elsewhere (in the ChatGPT app, or a `codex resume` of its own)
 * is reported from there, as the user stepping in. A session taken over while its turn ran is let go of once the
 * turn has ended (writer.js). It looks for new and stopped sessions every SYNC_MS, checks the daemon answers every
 * KEEPALIVE_MS, and reconnects (with back-off) after a drop; a daemon that isn't running is started, as long as
 * there is a session to follow. It is connected while the session stream is and, when there are sessions to
 * follow, the daemon connection is up with each of them followed or looked at. The account's limits the daemon
 * pushes (`account/rateLimits/updated`) are kept for the wake's usage block (usage.js), read once on each connect.
 */

export const SYNC_MS = 1000;
export const KEEPALIVE_MS = 30_000;
export const KEEPALIVE_TIMEOUT_MS = 10_000;
export const RECONNECT_MIN_MS = 2_000;
export const RECONNECT_MAX_MS = 60_000;
/**
 * Turns read per page when a session is (re)subscribed, and at most this many pages: back to the newest turn whose
 * end was reported already.
 */
export const CATCH_UP_TURNS = 10;
export const CATCH_UP_PAGES = 5;
/** A session that couldn't be subscribed (or looked at) is tried again after this long. */
export const SUBSCRIBE_RETRY_MS = 30_000;
/** How often a session that isn't followed live is looked at. */
export const POLL_MS = 5_000;

const realTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h),
  now: () => Date.now(),
};

/** This backend's sessions to follow: every one not stopped, by Codex thread id. */
function wantedSessions(registry) {
  const out = new Map();
  for (const r of Object.values(registry.sessions)) if (isRecord(r) && r.backend === BACKEND && r.state !== "stopped") out.set(r.sessionId, r);
  return out;
}

/** The registry says a turn may run in the session: the bot started one, or it waits on an approval. */
const mayRun = (rec) => rec.state === "busy" || rec.state === "waiting-approval";

/**
 * @param {{ onValues: Function, onDrop?: Function, onConnectFailed?: Function, log?: Function, timers?: object,
 *   tickMs?: number, connect?: typeof connectDaemon, readRegistry?: typeof readSessionRegistry,
 *   readTakeovers?: typeof readTakeovers, mapThread?: (thread: object) => object }} deps
 *   `mapThread`: applied to every shell thread the stream sends (the backend adds its instance)
 */
export function createCodexStream(deps) {
  const t = deps.timers ?? realTimers;
  const log = deps.log ?? (() => {});
  const connect = deps.connect ?? connectDaemon;
  const readRegistry = deps.readRegistry ?? readSessionRegistry;
  const readHeld = deps.readTakeovers ?? readTakeovers;
  const mapThread = deps.mapThread ?? ((x) => x);
  const mapValues = (values) =>
    values.map((v) => {
      if (v.kind === "snapshot") return { ...v, snapshot: { ...v.snapshot, threads: v.snapshot.threads.map(mapThread) } };
      if (v.kind === "thread.updated") return { ...v, thread: mapThread(v.thread) };
      return v;
    });
  const sessions = createSessionStream({ backend: BACKEND, onValues: (values) => deps.onValues(mapValues(values)), log, timers: deps.timers, tickMs: deps.tickMs });

  let stopped = false;
  let conn = null;
  let connecting = false;
  /** When the current connection opened (a drop backs off unless it had been up RECONNECT_MAX_MS). */
  let connectedAt = 0;
  let retryAt = 0;
  let backoff = RECONNECT_MIN_MS;
  let syncTimer = null;
  let lastKeepalive = 0;
  let lastError = null;
  /** Codex thread id -> "pending" (thread/resume sent) | "on" */
  const subscribed = new Map();
  /** JSON-RPC id of a pending approval on this connection -> { sessionId, key } */
  const asks = new Map();
  /** Codex thread id -> { at, error }: its last subscribe failed (tried again after SUBSCRIBE_RETRY_MS) */
  const failed = new Map();
  /**
   * Codex thread id -> what the daemon sent about it while it was being subscribed: handled after its catch-up, so
   * a turn's end that came live is never reported before the turn's prompt the catch-up finds.
   */
  const held = new Map();
  /** Codex thread id -> { at, updatedAt, status, flags }: what the last look at a session not followed live found */
  const polled = new Map();
  /** Codex thread ids being looked at, or let go of, now */
  const polling = new Set();
  const releasing = new Set();
  /** Codex thread id -> when letting go of it last failed */
  const releaseFailed = new Map();
  /** Codex thread id -> how many status changes the daemon sent for it (a resume's answer is older than one after it) */
  const statusNotes = new Map();
  let wantedNow = new Map();
  let takeovers = {};

  // The registry is read only when a user message asks (not for every streamed delta), once per call.
  const isBotsFor = (sessionId) => {
    let rec;
    return (clientId) => {
      rec ??= sessionRecordOf(readRegistry(), sessionId) ?? null;
      return Boolean(rec) && sentBy(rec, clientId);
    };
  };
  const safeReport = (batch) => {
    try {
      report(batch);
    } catch (e) {
      log("codex-feed-failed", { error: redactSecrets(e?.message ?? String(e)) });
    }
  };

  /** Hold what comes for a session still being subscribed; true when held. */
  const holdFor = (threadId, item) => {
    if (typeof threadId !== "string" || subscribed.get(threadId) !== "pending") return false;
    held.get(threadId)?.push(item);
    return true;
  };

  const onNotification = (method, params) => {
    if (method === "account/rateLimits/updated") {
      noteRateLimitsPushed(params?.rateLimits);
      return;
    }
    // A followed thread's status as the daemon has it now: once its turn has ended it is no longer followed.
    if (method === "thread/status/changed" && typeof params?.threadId === "string" && subscribed.has(params.threadId)) {
      statusNotes.set(params.threadId, (statusNotes.get(params.threadId) ?? 0) + 1);
      const prev = polled.get(params.threadId);
      polled.set(params.threadId, { at: prev?.at ?? t.now(), updatedAt: prev?.updatedAt, seq: prev?.seq, status: params.status?.type ?? null });
    }
    if (holdFor(params?.threadId, () => handleNotification(method, params))) return;
    handleNotification(method, params);
  };

  const handleNotification = (method, params) => {
    if (method === "serverRequest/resolved") {
      const ask = asks.get(params?.requestId);
      if (ask) {
        asks.delete(params.requestId);
        safeReport(resolvedEvents(ask.sessionId, ask.key));
      }
      return;
    }
    if (method === "thread/closed" && typeof params?.threadId === "string") {
      // Unloaded by the daemon: subscribed again on the next sync if the session is still followed.
      subscribed.delete(params.threadId);
      return;
    }
    if (!wantedNow.has(params?.threadId)) return;
    const batch = notificationEvents(method, params, isBotsFor(params.threadId));
    if (batch) safeReport(batch);
  };

  const onRequest = (req) => {
    if (holdFor(req.params?.threadId, () => handleRequest(req))) return;
    handleRequest(req);
  };

  const handleRequest = ({ id, method, params }) => {
    if (!wantedNow.has(params?.threadId)) return;
    const batch = requestEvents(method, params);
    if (!batch) return;
    asks.set(id, { sessionId: batch.sessionId, key: askKey(params) });
    safeReport(batch);
  };

  /** `backOff` false: dropped on purpose (nothing to follow), so the next connect isn't held back. */
  const dropConnection = (reason, { backOff = true } = {}) => {
    const had = conn;
    conn = null;
    subscribed.clear();
    asks.clear();
    held.clear();
    polled.clear();
    statusNotes.clear();
    if (had) {
      try {
        had.close();
      } catch {
        /* closing anyway */
      }
      log("codex-daemon-dropped", { reason: redactSecrets(String(reason ?? "")) });
      // A daemon that takes the connection and drops it again is not reconnected every tick: the wait doubles
      // until a connection stays up.
      if (backOff) {
        if (t.now() - connectedAt >= RECONNECT_MAX_MS) backoff = RECONNECT_MIN_MS;
        retryAt = t.now() + backoff;
        backoff = Math.min(backoff * 2, RECONNECT_MAX_MS);
      }
      deps.onDrop?.(reason);
    }
  };

  /** The session's turns newer than the newest one whose end it reported (oldest first), up to CATCH_UP_PAGES pages. */
  async function recentTurns(c, sessionId) {
    const seen = new Set(sessionRecordOf(readRegistry(), sessionId)?.codex?.seen ?? []);
    const turns = [];
    let cursor = null;
    for (let i = 0; i < CATCH_UP_PAGES; i++) {
      const page = await c.request("thread/turns/list", { threadId: sessionId, limit: CATCH_UP_TURNS, sortDirection: "desc", itemsView: "summary", ...(cursor ? { cursor } : {}) });
      const data = Array.isArray(page?.data) ? page.data : [];
      turns.push(...data);
      cursor = typeof page?.nextCursor === "string" && page.nextCursor ? page.nextCursor : null;
      if (!cursor || data.some((turn) => seen.has(`end:${turn?.id}`))) break;
    }
    return turns.reverse();
  }

  async function subscribe(sessionId, rec) {
    subscribed.set(sessionId, "pending");
    held.set(sessionId, []);
    const c = conn;
    try {
      // The watcher never loads a thread itself (the bot's own commands do): one the daemon hasn't loaded is only
      // looked at, so another app that has it (or may open it) keeps it.
      const read = await c.request("thread/read", { threadId: sessionId, includeTurns: false });
      if (conn !== c) return;
      // Taken over or stopped meanwhile (either may have let go of it already): not loaded again.
      if (read?.thread?.status?.type === "notLoaded" || !stillFollowed(rec)) {
        const waiting = held.get(sessionId) ?? [];
        held.delete(sessionId);
        subscribed.delete(sessionId);
        // Looked at on the next sync (its turns read then), and not followed again until the session changes.
        polled.set(sessionId, { at: -Infinity, updatedAt: undefined, status: read?.thread?.status?.type ?? null, seq: rec.seq });
        failed.delete(sessionId);
        for (const handle of waiting) handle();
        return;
      }
      const notesBefore = statusNotes.get(sessionId) ?? 0;
      const resumed = await c.request("thread/resume", { threadId: sessionId, excludeTurns: true });
      if (conn !== c) return;
      // A status change the daemon sent after the resume is newer than the resume's answer.
      const status = (statusNotes.get(sessionId) ?? 0) !== notesBefore ? polled.get(sessionId)?.status ?? null : (resumed?.thread?.status?.type ?? null);
      polled.set(sessionId, { at: t.now(), updatedAt: undefined, status, seq: rec.seq });
      if (!stillFollowed(rec)) {
        // Taken over or stopped while it was being loaded: let go of again (their release may have run before the load).
        held.delete(sessionId);
        subscribed.delete(sessionId);
        c.request("thread/unsubscribe", { threadId: sessionId }).catch(() => {});
        if (userHasNow(rec)) {
          if (readHeld().threads[rec.threadId]?.state === "taken-over") setReleaseAfterTurn(rec.threadId, true);
        } else {
          const stopped = () => readRegistry().sessions[rec.threadId]?.state === "stopped";
          releaseOnConn(c, sessionId, { stillWanted: stopped }).catch((e) => log("codex-release-failed", { sessionId, error: redactSecrets(e?.message ?? String(e)) }));
        }
        return;
      }
      const turns = await recentTurns(c, sessionId);
      if (conn !== c) return;
      safeReport(turnsEvents(sessionId, turns, isBotsFor(sessionId)));
      approvalGone(sessionId, rec, resumed?.thread?.status);
      // Then what came meanwhile, in order (the keys skip what the catch-up already reported).
      const waiting = held.get(sessionId) ?? [];
      held.delete(sessionId);
      subscribed.set(sessionId, "on");
      for (const handle of waiting) handle();
      failed.delete(sessionId);
    } catch (e) {
      if (conn !== c) return;
      // A retry subscribes again: the daemon asks a pending approval again then, and the catch-up reads the turns.
      held.delete(sessionId);
      subscribed.delete(sessionId);
      const error = redactSecrets(e?.message ?? String(e));
      if (failed.get(sessionId)?.error !== error) log("codex-subscribe-failed", { sessionId, error });
      failed.set(sessionId, { at: t.now(), error });
    }
  }

  /** The user has the session now (the takeover store read again, not the sync's copy). */
  const userHasNow = (rec) => {
    try {
      return HELD_STATES.has(readHeld().threads[rec.threadId]?.state);
    } catch {
      return true;
    }
  };

  /** The session is still one to follow: in the registry, not stopped, and the user doesn't have it (read again now). */
  const stillFollowed = (rec) => {
    const now = readRegistry().sessions[rec.threadId];
    return isRecord(now) && now.state !== "stopped" && !userHasNow(rec);
  };

  /** An approval answered while this feed was away: the daemon doesn't ask it again, and nothing else clears it. */
  function approvalGone(sessionId, rec, status) {
    const flags = status?.activeFlags ?? [];
    if (rec.activity?.approval && !flags.includes("waitingOnApproval") && !flags.includes("waitingOnUserInput")) {
      safeReport({ sessionId, candidates: [{ key: `done:catch-up:${rec.activity.approval.id}`, event: { event: "approval-resolved" } }] });
    }
  }

  /**
   * Look at a session that isn't followed live, without loading it (`thread/read`): when it changed since the last
   * look (or on the first), its recent turns are read and reported, so a turn the user ran in another app counts.
   */
  async function poll(sessionId, rec) {
    polling.add(sessionId);
    const c = conn;
    try {
      const read = await c.request("thread/read", { threadId: sessionId, includeTurns: false });
      if (conn !== c) return;
      const status = read?.thread?.status ?? null;
      const updatedAt = read?.thread?.updatedAt ?? null;
      const prev = polled.get(sessionId);
      if (!prev || prev.updatedAt !== updatedAt || updatedAt === null) {
        const turns = await recentTurns(c, sessionId);
        if (conn !== c) return;
        safeReport(turnsEvents(sessionId, turns, isBotsFor(sessionId)));
        if (status) approvalGone(sessionId, rec, status);
      }
      polled.set(sessionId, { at: t.now(), updatedAt, status: status?.type ?? null, seq: rec.seq });
      failed.delete(sessionId);
    } catch (e) {
      if (conn !== c) return;
      const error = redactSecrets(e?.message ?? String(e));
      if (failed.get(sessionId)?.error !== error) log("codex-poll-failed", { sessionId, error });
      failed.set(sessionId, { at: t.now(), error });
    } finally {
      polling.delete(sessionId);
    }
  }

  /** Let the daemon go of a session taken over while its turn ran, now that the turn has ended (writer.js). */
  async function releaseAfterTurn(sessionId, rec) {
    releasing.add(sessionId);
    const c = conn;
    try {
      // Handed back meanwhile: kept (the bot has it again).
      const out = await releaseOnConn(c, sessionId, { stillWanted: () => readHeld().threads[rec.threadId]?.state === "taken-over" });
      if (out.reason === "turn-running") return;
      setReleaseAfterTurn(rec.threadId, false);
      releaseFailed.delete(sessionId);
      log("codex-released", { sessionId, released: out.released, ...(out.reason ? { reason: out.reason } : {}) });
    } catch (e) {
      releaseFailed.set(sessionId, t.now());
      log("codex-release-failed", { sessionId, error: redactSecrets(e?.message ?? String(e)) });
    } finally {
      releasing.delete(sessionId);
    }
  }

  async function ensureConnected() {
    if (conn || connecting || t.now() < retryAt) return;
    connecting = true;
    try {
      // `c` is set only once connect resolves: a close before that (initialize failing) is connect's own error.
      let c = null;
      c = await connect({ onNotification, onRequest, onClose: (reason) => c !== null && conn === c && dropConnection(reason) });
      if (stopped) {
        c.close();
        return;
      }
      conn = c;
      connectedAt = t.now();
      lastKeepalive = t.now();
      if (lastError) log("codex-daemon-recovered");
      lastError = null;
      log("codex-daemon-connected");
      c.request("account/rateLimits/read", {}).then((answer) => noteRateLimitsRead(answer), () => {});
    } catch (e) {
      const msg = redactSecrets(e?.message ?? String(e));
      if (msg !== lastError) log("codex-daemon-unreachable", { error: msg });
      lastError = msg;
      retryAt = t.now() + backoff;
      backoff = Math.min(backoff * 2, RECONNECT_MAX_MS);
      deps.onConnectFailed?.();
    } finally {
      connecting = false;
    }
  }

  async function sync() {
    syncTimer = null;
    if (stopped) return;
    try {
      wantedNow = wantedSessions(readRegistry());
      takeovers = readHeld().threads;
      if (wantedNow.size === 0) {
        if (conn) dropConnection("no sessions to follow", { backOff: false });
      } else {
        await ensureConnected();
        if (conn) {
          const userHas = (rec) => HELD_STATES.has(takeovers[rec.threadId]?.state);
          const live = (sessionId, rec) => {
            if (userHas(rec)) return false;
            const p = polled.get(sessionId);
            if (p?.status === "active") return true;
            // Not loaded in the daemon at the last look and the session unchanged since: only looked at.
            return mayRun(rec) && !(p?.status === "notLoaded" && p.seq === rec.seq);
          };
          for (const [sessionId, rec] of wantedNow) {
            if (subscribed.has(sessionId) || polling.has(sessionId)) continue;
            const f = failed.get(sessionId);
            if (f && t.now() - f.at < SUBSCRIBE_RETRY_MS) continue;
            if (live(sessionId, rec)) subscribe(sessionId, rec);
            else if (t.now() - (polled.get(sessionId)?.at ?? -Infinity) >= POLL_MS) poll(sessionId, rec);
          }
          for (const sessionId of [...failed.keys()]) if (!wantedNow.has(sessionId)) failed.delete(sessionId);
          for (const sessionId of [...polled.keys()]) if (!wantedNow.has(sessionId)) polled.delete(sessionId);
          for (const [sessionId, how] of [...subscribed]) {
            const rec = wantedNow.get(sessionId);
            // Followed until its turn has ended (or the user has it); held for a session still being subscribed.
            if (rec && (how === "pending" || live(sessionId, rec))) continue;
            subscribed.delete(sessionId);
            // Looked at again from its next turn on, the daemon's status fresh.
            polled.set(sessionId, { at: t.now(), updatedAt: undefined, status: null });
            conn.request("thread/unsubscribe", { threadId: sessionId }).catch(() => {});
          }
          for (const [sessionId, rec] of wantedNow) {
            if (!rec.codex?.releaseAfterTurn || releasing.has(sessionId)) continue;
            if (takeovers[rec.threadId]?.state !== "taken-over") setReleaseAfterTurn(rec.threadId, false);
            else if (!mayRun(rec) && t.now() - (releaseFailed.get(sessionId) ?? -Infinity) >= SUBSCRIBE_RETRY_MS) releaseAfterTurn(sessionId, rec);
          }
          if (t.now() - lastKeepalive >= KEEPALIVE_MS) {
            lastKeepalive = t.now();
            const c = conn;
            c.request("thread/loaded/list", {}, { timeoutMs: KEEPALIVE_TIMEOUT_MS }).catch((e) => conn === c && dropConnection(`no answer to a keep-alive (${e?.message ?? e})`));
          }
        }
      }
    } catch (e) {
      log("codex-sync-failed", { error: redactSecrets(e?.message ?? String(e)) });
    }
    if (!stopped) syncTimer = t.setTimeout(sync, SYNC_MS);
  }

  return {
    start: () => {
      sessions.start();
      sync();
    },
    stop: () => {
      stopped = true;
      sessions.stop();
      if (syncTimer) t.clearTimeout(syncTimer);
      syncTimer = null;
      const c = conn;
      conn = null;
      c?.close();
    },
    /** A session that keeps failing to subscribe (deleted in Codex, say) doesn't hold the rest as disconnected. */
    get connected() {
      if (!sessions.connected) return false;
      if (wantedNow.size === 0) return true;
      return Boolean(conn) && [...wantedNow.keys()].every((id) => (subscribed.has(id) ? subscribed.get(id) === "on" : polled.has(id) || failed.has(id)));
    },
  };
}
