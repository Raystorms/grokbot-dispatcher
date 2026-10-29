import { redactSecrets } from "../../redact.js";
import { isRecord, readSessionRegistry } from "../../state/session-registry.js";
import { createSessionStream } from "../../sessions/session-feed.js";
import { connectDaemon } from "./daemon.js";
import { BACKEND, askKey, notificationEvents, report, requestEvents, resolvedEvents, sentBy, sessionRecordOf, turnsEvents } from "./feed.js";
import { noteRateLimitsPushed, noteRateLimitsRead } from "./usage.js";

/**
 * The codex lane's live stream (`events.stream`): the shared session stream (lib/sessions/session-feed.js: the
 * hook inbox drained every second, changed sessions out as `thread.updated`) fed by one connection to the Codex
 * daemon. The connection subscribes to each of this backend's sessions that isn't stopped (`thread/resume`, which
 * also brings back an approval still pending), reads its recent turns to catch up, and from then on reports what
 * the daemon tells it (feed.js). It looks for new and stopped sessions every SYNC_MS, checks the daemon answers
 * every KEEPALIVE_MS, and reconnects (with back-off) after a drop; a daemon that isn't running is started, as
 * long as there is a session to follow. It is connected while the session stream is and, when there are sessions
 * to follow, the daemon connection is up with all of them subscribed. The account's limits the daemon pushes
 * (`account/rateLimits/updated`) are kept for the wake's usage block (usage.js), read once on each connect.
 */

export const SYNC_MS = 1000;
export const KEEPALIVE_MS = 30_000;
export const KEEPALIVE_TIMEOUT_MS = 10_000;
export const RECONNECT_MIN_MS = 2_000;
export const RECONNECT_MAX_MS = 60_000;
/** Turns read per session when it is (re)subscribed. */
export const CATCH_UP_TURNS = 10;
/** A session that couldn't be subscribed is tried again after this long. */
export const SUBSCRIBE_RETRY_MS = 30_000;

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

/**
 * @param {{ onValues: Function, onDrop?: Function, onConnectFailed?: Function, log?: Function, timers?: object,
 *   tickMs?: number, connect?: typeof connectDaemon, readRegistry?: typeof readSessionRegistry,
 *   mapThread?: (thread: object) => object }} deps
 *   `mapThread`: applied to every shell thread the stream sends (the backend adds its instance)
 */
export function createCodexStream(deps) {
  const t = deps.timers ?? realTimers;
  const log = deps.log ?? (() => {});
  const connect = deps.connect ?? connectDaemon;
  const readRegistry = deps.readRegistry ?? readSessionRegistry;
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
  let wantedNow = new Map();

  const isBotsFor = (sessionId) => {
    const rec = sessionRecordOf(readRegistry(), sessionId);
    return (clientId) => Boolean(rec) && sentBy(rec, clientId);
  };
  const safeReport = (batch) => {
    try {
      report(batch);
    } catch (e) {
      log("codex-feed-failed", { error: redactSecrets(e?.message ?? String(e)) });
    }
  };

  const onNotification = (method, params) => {
    if (method === "account/rateLimits/updated") {
      noteRateLimitsPushed(params?.rateLimits);
      return;
    }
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

  const onRequest = ({ id, method, params }) => {
    if (!wantedNow.has(params?.threadId)) return;
    const batch = requestEvents(method, params);
    if (!batch) return;
    asks.set(id, { sessionId: batch.sessionId, key: askKey(params) });
    safeReport(batch);
  };

  const dropConnection = (reason) => {
    const had = conn;
    conn = null;
    subscribed.clear();
    asks.clear();
    if (had) {
      try {
        had.close();
      } catch {
        /* closing anyway */
      }
      log("codex-daemon-dropped", { reason: redactSecrets(String(reason ?? "")) });
      deps.onDrop?.(reason);
    }
  };

  async function subscribe(sessionId, rec) {
    subscribed.set(sessionId, "pending");
    const c = conn;
    try {
      const resumed = await c.request("thread/resume", { threadId: sessionId, excludeTurns: true });
      if (conn !== c) return;
      const page = await c.request("thread/turns/list", { threadId: sessionId, limit: CATCH_UP_TURNS, sortDirection: "desc", itemsView: "summary" });
      if (conn !== c) return;
      const turns = [...(page?.data ?? [])].reverse();
      safeReport(turnsEvents(sessionId, turns, isBotsFor(sessionId)));
      // An approval answered while this feed was away: the daemon doesn't ask it again, and nothing else clears it.
      const flags = resumed?.thread?.status?.activeFlags ?? [];
      if (rec.activity?.approval && !flags.includes("waitingOnApproval") && !flags.includes("waitingOnUserInput")) {
        safeReport({ sessionId, candidates: [{ key: `done:catch-up:${rec.activity.approval.id}`, event: { event: "approval-resolved" } }] });
      }
      subscribed.set(sessionId, "on");
      failed.delete(sessionId);
    } catch (e) {
      if (conn !== c) return;
      subscribed.delete(sessionId);
      const error = redactSecrets(e?.message ?? String(e));
      if (failed.get(sessionId)?.error !== error) log("codex-subscribe-failed", { sessionId, error });
      failed.set(sessionId, { at: t.now(), error });
    }
  }

  async function ensureConnected() {
    if (conn || connecting || t.now() < retryAt) return;
    connecting = true;
    try {
      const c = await connect({ onNotification, onRequest, onClose: (reason) => conn === c && dropConnection(reason) });
      if (stopped) {
        c.close();
        return;
      }
      conn = c;
      backoff = RECONNECT_MIN_MS;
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
      if (wantedNow.size === 0) {
        if (conn) dropConnection("no sessions to follow");
      } else {
        await ensureConnected();
        if (conn) {
          for (const [sessionId, rec] of wantedNow) {
            const f = failed.get(sessionId);
            if (!subscribed.has(sessionId) && !(f && t.now() - f.at < SUBSCRIBE_RETRY_MS)) subscribe(sessionId, rec);
          }
          for (const sessionId of [...failed.keys()]) if (!wantedNow.has(sessionId)) failed.delete(sessionId);
          for (const sessionId of [...subscribed.keys()]) {
            if (wantedNow.has(sessionId)) continue;
            subscribed.delete(sessionId);
            conn.request("thread/unsubscribe", { threadId: sessionId }).catch(() => {});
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
      return Boolean(conn) && [...wantedNow.keys()].every((id) => subscribed.get(id) === "on" || failed.has(id));
    },
  };
}
