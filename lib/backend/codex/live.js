// Over 400 lines: following, looking at and letting go of the sessions share one connection and its per-session
// maps (subscribed, held, polled, releasing); split, each part would need the others' state.
import { redactSecrets } from "../../redact.js";
import { isRecord, isSessionDone, readSessionRegistry, updateSessions } from "../../state/session-registry.js";
import { writeHookEvent } from "../../sessions/hook-events.js";
import { HELD_STATES, readTakeovers } from "../../state/takeover-store.js";
import { createSessionStream, SESSION_TICK_MS } from "../../sessions/session-feed.js";
import { connectDaemon } from "./daemon.js";
import { BACKEND, askKey, notificationEvents, report, requestEvents, resolvedEvents, sentBy, sessionRecordOf, turnsEvents } from "./feed.js";
import { noteRateLimitsPushed, noteRateLimitsRead } from "./usage.js";
import { archiveOwed, isInUseError, releaseOnConn, setReleaseAfterTurn } from "./writer.js";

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
 * Every other session that isn't stopped or done (settled, or archived: a `stop` archives it) is looked at without
 * loading it (`thread/read`, and its recent turns when it changed): every POLL_MS at first, then, while nothing
 * changes, less and less often, up to every POLL_IDLE_MS; anything new (a change the look finds, a new turn, the bot
 * or a hook event changing the session in the registry) brings it back to POLL_MS. A turn the user ran elsewhere (in
 * the ChatGPT app, or a `codex resume` of its own) is reported from there, as the user stepping in. A session the
 * daemon says it doesn't have (deleted in Codex) is marked gone (`goneAt`) and no longer looked at: a turn it had
 * running ends as interrupted, its one wake; any other refusal is tried again after SUBSCRIBE_RETRY_MS, doubling up
 * to FAILED_RETRY_MAX_MS while it keeps failing. A session taken over while its turn ran is let go of once the
 * turn has ended (writer.js), and so is one settled while its turn ran or while the daemon was out of reach, which
 * letting go of archives in the ChatGPT app (settle.js); at most RELEASE_CONCURRENCY at a time. It looks for new and stopped sessions on each tick of the session stream (SYNC_MS, one
 * timer for both), checks the daemon answers every
 * KEEPALIVE_MS, and reconnects (with back-off) after a drop; a daemon that isn't running is started, as long as
 * there is a session to follow. It is connected while the session stream is and, when there are sessions to
 * follow, the daemon connection is up with each of them followed or looked at. The account's limits the daemon
 * pushes (`account/rateLimits/updated`) are kept for the wake's usage block (usage.js), read once on each connect.
 */

/** The session stream's tick, which the sync rides on. */
export const SYNC_MS = SESSION_TICK_MS;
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
/** How often a session that isn't followed live is looked at, at first and again after anything changed… */
export const POLL_MS = 5_000;
/** …and at most this far apart while nothing does (the wait doubles on each look that finds nothing new). */
export const POLL_IDLE_MS = 5 * 60_000;
/** A session the daemon keeps refusing (not as deleted) is tried again at most this far apart. */
export const FAILED_RETRY_MAX_MS = 30 * 60_000;
/** Pending releases and archives under way at once (a migration may leave many settled sessions to archive). */
export const RELEASE_CONCURRENCY = 4;

/** The daemon says it has no such thread (deleted in Codex, or never there). */
const isGoneError = (e) => e?.code === "codex-rejected" && /not found|no rollout|no such thread|unknown thread|does not exist/i.test(e?.message ?? "");

const realTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h),
  now: () => Date.now(),
};

/** The registry says a turn may run in the session: the bot started one, or it waits on an approval. */
const mayRun = (rec) => rec.state === "busy" || rec.state === "waiting-approval";

/** A takeover asked the daemon to let go of the session once its turn ends, and that hasn't happened yet. */
const releasePending = (rec) => Boolean(rec.codex?.releaseAfterTurn);

/**
 * This backend's sessions to follow, by Codex thread id: every one not stopped or gone, and not done (settled or
 * archived) unless a turn may still run in it or a release is pending. A session settled mid-turn is followed until
 * that turn ends, so its state leaves busy and the watcher can move it to Settled (lib/watcher/core/retire.js moves
 * no busy thread), and then until the daemon has let go of it, if a takeover asked for that.
 */
export function wantedSessions(registry) {
  const out = new Map();
  for (const r of Object.values(registry.sessions)) {
    if (isRecord(r) && r.backend === BACKEND && r.state !== "stopped" && (!isSessionDone(r) || mayRun(r) || releasePending(r)) && !r.goneAt) out.set(r.sessionId, r);
  }
  return out;
}

/**
 * Settled sessions whose archive in the ChatGPT app is still to do (settle.js) that wantedSessions leaves out: a
 * stopped one (settled after `stop`, or queued by the store's migration). They are archived, never followed or looked
 * at: a stopped session reports nothing more.
 */
export function stoppedArchivesDue(registry) {
  const out = new Map();
  for (const r of Object.values(registry.sessions)) {
    if (isRecord(r) && r.backend === BACKEND && r.state === "stopped" && r.settledAt != null && releasePending(r) && !r.goneAt) out.set(r.sessionId, r);
  }
  return out;
}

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
  // Its sync rides on the session stream's tick: one timer for the lane.
  const sessions = createSessionStream({ backend: BACKEND, onValues: (values) => deps.onValues(mapValues(values)), log, timers: deps.timers, tickMs: deps.tickMs, afterTick: () => sync() });

  let stopped = false;
  let conn = null;
  let connecting = false;
  /** When the current connection opened (a drop backs off unless it had been up RECONNECT_MAX_MS). */
  let connectedAt = 0;
  let retryAt = 0;
  let backoff = RECONNECT_MIN_MS;
  let syncing = false;
  let lastKeepalive = 0;
  let lastError = null;
  /** Codex thread id -> "pending" (thread/resume sent) | "on" */
  const subscribed = new Map();
  /** JSON-RPC id of a pending approval on this connection -> { sessionId, key } */
  const asks = new Map();
  /** Codex thread id -> { at, error, retryMs }: its last subscribe or look failed (tried again after `retryMs`) */
  const failed = new Map();
  /** Codex thread id -> how long after its last look a session not followed live is looked at again (POLL_MS…POLL_IDLE_MS) */
  const pollEvery = new Map();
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
    pollEvery.clear();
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
      noteFailed(sessionId, rec, e, "codex-subscribe-failed");
    }
  }

  /**
   * A subscribe or look that failed: a session the daemon says it doesn't have is marked gone (markGone); another one
   * is tried again after SUBSCRIBE_RETRY_MS, the wait doubling (up to FAILED_RETRY_MAX_MS) while the daemon keeps
   * refusing it the same way.
   */
  function noteFailed(sessionId, rec, e, event) {
    const error = redactSecrets(e?.message ?? String(e));
    if (isGoneError(e)) {
      failed.delete(sessionId);
      markGone(sessionId, rec, error);
      return;
    }
    const prev = failed.get(sessionId);
    const same = prev?.error === error;
    if (!same) log(event, { sessionId, error });
    const retryMs = same && e?.code === "codex-rejected" ? Math.min((prev.retryMs ?? SUBSCRIBE_RETRY_MS) * 2, FAILED_RETRY_MAX_MS) : SUBSCRIBE_RETRY_MS;
    failed.set(sessionId, { at: t.now(), error, retryMs });
  }

  /**
   * The daemon has no such thread (deleted in Codex): the session is marked gone and no longer looked at. A turn it
   * had running ends (as interrupted, through the hook inbox like any session end): that end is its one wake. The
   * bot's next send clears the mark if the thread is there after all (session-ops.js markBusy).
   */
  function markGone(sessionId, rec, error) {
    try {
      // The end first: once it is in the inbox the session is stopped (never looked at again) and its turn ends, even
      // if the mark below doesn't land. Marked first, a failed or lost end would leave the turn running forever.
      writeHookEvent({ backend: BACKEND, event: "session-ended", sessionId });
      updateSessions((all, nowIso) => {
        const now = all[rec.threadId];
        if (isRecord(now) && now.sessionId === sessionId) now.goneAt ??= nowIso;
      });
      polled.delete(sessionId);
      pollEvery.delete(sessionId);
      log("codex-session-gone", { sessionId, threadId: rec.threadId, error });
    } catch (e) {
      // Tried again after SUBSCRIBE_RETRY_MS (the session is still wanted until its end is in).
      log("codex-feed-failed", { error: redactSecrets(e?.message ?? String(e)) });
      failed.set(sessionId, { at: t.now(), error, retryMs: SUBSCRIBE_RETRY_MS });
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
      const changed = !prev || prev.updatedAt !== updatedAt || updatedAt === null;
      if (changed) {
        const turns = await recentTurns(c, sessionId);
        if (conn !== c) return;
        safeReport(turnsEvents(sessionId, turns, isBotsFor(sessionId)));
        if (status) approvalGone(sessionId, rec, status);
      }
      // Something new: looked at again soon. Nothing: the wait doubles, up to POLL_IDLE_MS.
      pollEvery.set(sessionId, changed ? POLL_MS : Math.min((pollEvery.get(sessionId) ?? POLL_MS) * 2, POLL_IDLE_MS));
      polled.set(sessionId, { at: t.now(), updatedAt, status: status?.type ?? null, seq: rec.seq });
      failed.delete(sessionId);
    } catch (e) {
      if (conn !== c) return;
      noteFailed(sessionId, rec, e, "codex-poll-failed");
    } finally {
      polling.delete(sessionId);
    }
  }

  /**
   * Let the daemon go of a session taken over while its turn ran, now that the turn has ended (writer.js), or archive
   * a settled one whose archive waited for its turn or for the daemon (settle.js).
   */
  async function releaseAfterTurn(sessionId, rec) {
    releasing.add(sessionId);
    const c = conn;
    try {
      // Handed back meanwhile: kept (the bot has it again). A done session (settled or archived) is let go of whatever
      // its takeover says: nothing follows it any more, and the watcher drops the takeover once it settles it.
      // Both read again when it is asked (after the daemon's answers): reactivated and handed back meanwhile, it is kept.
      const stillWanted = () => isSessionDone(sessionRecordOf(readRegistry(), sessionId)) || readHeld().threads[rec.threadId]?.state === "taken-over";
      const out = await releaseOnConn(c, sessionId, { stillWanted });
      if (out.reason === "turn-running") return;
      setReleaseAfterTurn(rec.threadId, archiveOwed(rec.threadId, out));
      releaseFailed.delete(sessionId);
      log("codex-released", { sessionId, released: out.released, ...(out.archived ? { archived: true } : {}), ...(out.reason ? { reason: out.reason } : {}) });
    } catch (e) {
      // A settled thread Codex refuses to archive (deleted there, say) is not tried again: nothing would change that.
      // One another app has open is (once that app lets go of it).
      if (e?.code === "codex-rejected" && !e.archived && !isInUseError(e) && isSessionDone(sessionRecordOf(readRegistry(), sessionId))) setReleaseAfterTurn(rec.threadId, false);
      else releaseFailed.set(sessionId, t.now());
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
    // A tick that comes while the last sync still waits on the daemon leaves it be.
    if (stopped || syncing) return;
    syncing = true;
    try {
      const registry = readRegistry();
      wantedNow = wantedSessions(registry);
      const archivesDue = stoppedArchivesDue(registry);
      takeovers = readHeld().threads;
      if (wantedNow.size === 0 && archivesDue.size === 0) {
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
            if (f && t.now() - f.at < (f.retryMs ?? SUBSCRIBE_RETRY_MS)) continue;
            const p = polled.get(sessionId);
            // Changed in the registry since the last look (the bot sent, a hook said something): looked at soon again.
            if (p && p.seq !== undefined && p.seq !== rec.seq) pollEvery.delete(sessionId);
            if (live(sessionId, rec)) subscribe(sessionId, rec);
            else if (t.now() - (p?.at ?? -Infinity) >= (pollEvery.get(sessionId) ?? POLL_MS)) poll(sessionId, rec);
          }
          for (const sessionId of [...failed.keys()]) if (!wantedNow.has(sessionId)) failed.delete(sessionId);
          for (const sessionId of [...polled.keys()]) if (!wantedNow.has(sessionId)) polled.delete(sessionId);
          for (const sessionId of [...pollEvery.keys()]) if (!wantedNow.has(sessionId)) pollEvery.delete(sessionId);
          for (const [sessionId, how] of [...subscribed]) {
            const rec = wantedNow.get(sessionId);
            // Followed until its turn has ended (or the user has it); held for a session still being subscribed.
            if (rec && (how === "pending" || live(sessionId, rec))) continue;
            subscribed.delete(sessionId);
            // Looked at again from its next turn on, the daemon's status fresh.
            polled.set(sessionId, { at: t.now(), updatedAt: undefined, status: null });
            pollEvery.delete(sessionId);
            conn.request("thread/unsubscribe", { threadId: sessionId }).catch(() => {});
          }
          for (const [sessionId, rec] of [...wantedNow, ...archivesDue]) {
            if (!releasePending(rec) || releasing.has(sessionId)) continue;
            if (!isSessionDone(rec) && takeovers[rec.threadId]?.state !== "taken-over") setReleaseAfterTurn(rec.threadId, false);
            else if (!mayRun(rec) && releasing.size < RELEASE_CONCURRENCY && t.now() - (releaseFailed.get(sessionId) ?? -Infinity) >= SUBSCRIBE_RETRY_MS) releaseAfterTurn(sessionId, rec);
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
    } finally {
      syncing = false;
    }
  }

  return {
    start: () => sessions.start(),
    stop: () => {
      stopped = true;
      sessions.stop();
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
