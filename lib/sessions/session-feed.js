import { redactSecrets } from "../redact.js";
import { findSession, isRecord, readSessionRegistry, updateSessions } from "../state/session-registry.js";
import { drainHookEvents } from "./hook-events.js";

/**
 * The watcher's feed for a CLI backend (its `events` group, lib/backend/index.js), built from the session registry
 * (lib/state/session-registry.js) and the hook events its sessions report (lib/sessions/hook-events.js). The
 * watcher core reads threads in T3's shell and projection model, so each session is shown to it as one:
 * - a turn is a run, `<threadId>:turn:<n>` (sessionRunOrdinal orders them), started by the first prompt or
 *   approval while no turn runs and ended by `turn-ended` (completed) or `session-ended` (interrupted);
 * - a pending approval is the thread's `pendingRuntimeRequest`, `<threadId>:approval:<n>`;
 * - each prompt is a user message whose id is the prompt's digest (promptDigest), so a prompt the bot sent is
 *   in its sent log and any other one is the user stepping in (lib/takeover.js);
 * - the turn's last assistant message (from `turn-ended`) is the projection's last assistant message.
 * So the same wakes go out as for a T3 thread: the run's end, `approval-pending`, `user-stepped-in`.
 */

/** How often the stream drains the hook inbox and looks for changed sessions. */
export const SESSION_TICK_MS = 1000;
/** Prompts kept per session for telling the bot's from the user's (the step-in check reads only new ones). */
export const SESSION_PROMPTS_MAX = 20;

/** A run's position among the session's turns (the `<n>` of `…:turn:<n>`); 0 for any other id. */
export function sessionRunOrdinal(runId) {
  const m = /:turn:(\d+)$/.exec(String(runId ?? ""));
  return m ? Number(m[1]) : 0;
}

const runIdOf = (rec, turn) => (turn > 0 ? `${rec.threadId}:turn:${turn}` : null);

/**
 * The session after one hook event (a new record; `rec` is not changed).
 * @param {object} rec a registry record
 * @param {{ id: string, event: string, at: string, promptId?: string, message?: string, approval?: object }} ev
 */
export function applyHookEvent(rec, ev) {
  const a = { turn: 0, approvals: 0, prompts: [], ...(rec.activity ?? {}) };
  const running = a.runStatus === "running";
  const startTurn = () => {
    a.turn += 1;
    a.runStatus = "running";
    a.runStartedAt = ev.at;
    a.runEndedAt = null;
  };
  let state = rec.state;
  switch (ev.event) {
    case "prompt-submitted":
      if (!running) startTurn();
      a.latestUserMessageAt = ev.at;
      // No prompt text came with the hook: an id no sent log has, so it reads as the user's.
      a.prompts = [...a.prompts, { id: ev.promptId ?? `hook-event:${ev.id}`, at: ev.at }].slice(-SESSION_PROMPTS_MAX);
      a.approval = null;
      state = "busy";
      break;
    case "approval-requested":
      if (!running) startTurn();
      a.approvals += 1;
      a.approval = { id: `${rec.threadId}:approval:${a.approvals}`, kind: ev.approval?.kind ?? "other", ...(ev.approval?.detail ? { detail: ev.approval.detail } : {}), createdAt: ev.at };
      state = "waiting-approval";
      break;
    case "turn-ended":
      // A second end for a turn already ended says nothing new; an end with no turn seen at all is one turn.
      if (!running && a.turn > 0) return rec;
      if (!running) startTurn();
      a.runStatus = "completed";
      a.runEndedAt = ev.at;
      a.approval = null;
      if (ev.message) a.lastMessage = { text: ev.message, at: ev.at, runId: runIdOf(rec, a.turn) };
      state = "idle";
      break;
    case "session-ended":
      if (running) {
        a.runStatus = "interrupted";
        a.runEndedAt = ev.at;
      }
      a.approval = null;
      state = "stopped";
      break;
    default:
      return rec;
  }
  return { ...rec, state, stateAt: ev.at, activity: a };
}

/** The session as a T3 shell thread (lib/watcher/core/planning.js reads these fields). */
export function sessionShellThread(rec) {
  const a = rec.activity ?? {};
  const runId = runIdOf(rec, a.turn ?? 0);
  const running = a.runStatus === "running";
  let status = "idle";
  if (running) status = "running";
  else if (runId) status = a.runStatus ?? "completed";
  // Started, its first prompt not reported yet.
  else if (rec.state === "busy") status = "starting";
  return {
    id: rec.threadId,
    title: rec.name ?? null,
    projectId: null,
    status,
    latestRunId: runId,
    activeRunId: running ? runId : null,
    latestRunStartedAt: runId ? (a.runStartedAt ?? null) : null,
    latestRunCompletedAt: runId && !running ? (a.runEndedAt ?? null) : null,
    latestUserMessageAt: a.latestUserMessageAt ?? null,
    pendingRuntimeRequest: a.approval ? { id: a.approval.id, kind: a.approval.kind, createdAt: a.approval.createdAt } : null,
    createdAt: rec.startedAt ?? null,
    updatedAt: rec.stateAt ?? null,
    settledAt: null,
    archivedAt: null,
    worktreePath: rec.worktree ?? null,
    branch: rec.branch ?? null,
  };
}

/** The session as a T3 thread projection: its prompts, the last assistant message and a pending approval. */
export function sessionProjection(rec) {
  const a = rec.activity ?? {};
  const approval = a.approval;
  return {
    id: rec.threadId,
    messages: (a.prompts ?? []).map((p) => ({ id: p.id, role: "user", createdBy: "user", createdAt: p.at, updatedAt: p.at })),
    visibleTurnItems: a.lastMessage
      ? [{ position: 0, item: { type: "assistant_message", runId: a.lastMessage.runId, text: a.lastMessage.text, completedAt: a.lastMessage.at, updatedAt: a.lastMessage.at } }]
      : [],
    runtimeRequests: approval ? [{ id: approval.id, kind: approval.kind, status: "pending", createdAt: approval.createdAt }] : [],
    turnItems: approval?.detail ? [{ type: "approval_request", requestId: approval.id, prompt: approval.detail }] : [],
  };
}

const ownSessions = (registry, backend) => Object.values(registry.sessions).filter((r) => isRecord(r) && r.backend === backend);

/**
 * Apply the events waiting in `backend`'s inbox to its sessions (one locked registry write for the lot).
 * @returns {{ applied: number, dropped: number }}
 */
export function ingestHookEvents(backend, deps = {}) {
  const known = new Set(ownSessions(readSessionRegistry(deps), backend).map((r) => r.sessionId));
  return drainHookEvents(backend, {
    isKnown: (id) => known.has(id),
    now: deps.now,
    apply: (events) =>
      updateSessions((sessions) => {
        const bySession = new Map(Object.values(sessions).filter((r) => isRecord(r) && r.backend === backend).map((r) => [r.sessionId, r]));
        for (const ev of events) {
          const rec = bySession.get(ev.sessionId);
          if (!rec) continue; // removed since the drain started
          const next = applyHookEvent(rec, ev);
          sessions[rec.threadId] = next;
          bySession.set(ev.sessionId, next);
        }
      }, deps),
  });
}

/** `backend`'s sessions as a T3 shell snapshot (`snapshotSequence`: the registry's sequence). */
export function sessionSnapshot(backend, deps = {}) {
  const registry = readSessionRegistry(deps);
  return { snapshotSequence: registry.sequence, threads: ownSessions(registry, backend).map(sessionShellThread), archivedThreads: [] };
}

const realTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h),
};

/**
 * The live feed (`events.stream`): every `tickMs` the inbox is drained and each session changed since the last
 * look goes out as a `thread.updated` value (its `seq` as the sequence), one gone as `thread.removed`; the first
 * look sends them all as a `snapshot`. Local files only, so it is connected from the first look on.
 * @param {{ backend: string, onValues: (values: object[]) => void, log?: Function, timers?: object, tickMs?: number,
 *   now?: () => number }} deps
 */
export function createSessionStream({ backend, onValues, log = () => {}, timers, tickMs = SESSION_TICK_MS, now }) {
  const t = timers ?? realTimers;
  let connected = false;
  let stopped = false;
  let timer = null;
  let lastSeq = -1;
  let shown = new Set();
  let intakeError = null;
  const tick = () => {
    timer = null;
    if (stopped) return;
    try {
      ingestHookEvents(backend, { now });
      if (intakeError) log("hook-intake-recovered");
      intakeError = null;
    } catch (e) {
      const msg = redactSecrets(e?.message ?? String(e));
      if (msg !== intakeError) log("hook-intake-failed", { error: msg });
      intakeError = msg;
    }
    const registry = readSessionRegistry();
    const own = ownSessions(registry, backend);
    const values = [];
    if (!connected) {
      values.push({ kind: "snapshot", snapshot: { snapshotSequence: registry.sequence, threads: own.map(sessionShellThread), archivedThreads: [] } });
    } else if (registry.sequence !== lastSeq) {
      for (const rec of own) if ((rec.seq ?? 0) > lastSeq) values.push({ kind: "thread.updated", sequence: rec.seq ?? registry.sequence, thread: sessionShellThread(rec) });
      const ids = new Set(own.map((r) => r.threadId));
      for (const id of shown) if (!ids.has(id)) values.push({ kind: "thread.removed", threadId: id, sequence: registry.sequence });
    }
    shown = new Set(own.map((r) => r.threadId));
    lastSeq = registry.sequence;
    if (!connected) {
      connected = true;
      log("stream-connected");
    }
    if (values.length) onValues(values);
    if (!stopped) timer = t.setTimeout(tick, tickMs);
  };
  return {
    start: () => tick(),
    stop: () => {
      stopped = true;
      if (timer) t.clearTimeout(timer);
      timer = null;
    },
    get connected() {
      return connected;
    },
  };
}

/**
 * The parts of a CLI backend's `events` group the session registry answers, as backend methods (the session
 * argument first): `snapshot`, `stream`, `projection` and `pendingWork` (a session hands nothing off the watcher
 * can see: none). The backend adds the rest (the low-usage pause's messages, worktree signals).
 * @param {string} backend
 * @param {{ timers?: object, tickMs?: number, now?: () => number }} [opts]
 */
export function sessionEvents(backend, { timers, tickMs, now } = {}) {
  return {
    snapshot: async () => {
      // A failed drain is the stream's to report; the poll still shows the sessions as they are.
      try {
        ingestHookEvents(backend, { now });
      } catch {
        /* reported by the stream */
      }
      return sessionSnapshot(backend);
    },
    stream: (_session, { onValues, log }) => createSessionStream({ backend, onValues, log, timers, tickMs, now }),
    projection: async (_session, threadId) => {
      const rec = findSession(threadId);
      if (!rec || rec.backend !== backend) {
        const err = new Error(`No ${backend} session is thread ${threadId}`);
        err.code = "no-thread-match";
        throw err;
      }
      return sessionProjection(rec);
    },
    pendingWork: () => [],
  };
}
