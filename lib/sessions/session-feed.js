import { redactedError } from "../redact.js";
import { findSession, isRecord, readSessionRegistry, updateSessions } from "../state/session-registry.js";
import { readSentLog } from "../state/sent-log.js";
import { HELD_STATES, readTakeovers } from "../state/takeover-store.js";
import { claimHookEvents, hasHookEvents, promptDigest } from "./hook-events.js";

/**
 * The watcher's feed for a CLI backend (its `events` group, lib/backend/index.js), built from the session registry
 * (lib/state/session-registry.js) and the hook events its sessions report (lib/sessions/hook-events.js). The
 * watcher core reads threads in T3's shell and projection model, so each session is shown to it as one:
 * - a turn is a run, `<threadId>:turn:<n>` (sessionRunOrdinal orders them), started by the first prompt or
 *   approval while no turn runs and ended by `turn-ended` (completed, or its `outcome`) or `session-ended`
 *   (interrupted);
 * - a pending approval is the thread's `pendingRuntimeRequest`, `<threadId>:approval:<n>`, until a prompt, the
 *   turn's end or `approval-resolved`;
 * - each prompt is a user message whose id is its digest (promptDigest), `#<n>` added for the n-th time the same
 *   text comes (sessionPromptId), so a prompt the bot sent (recorded under nextSentPromptId) is in its sent log
 *   and any other one, the same words typed again included, is the user stepping in (lib/takeover.js);
 * - the projection keeps the recent turns (`runs`), so a turn that ended unseen behind the next one is still
 *   found, and their last assistant messages (from `turn-ended`).
 * Applying an event is idempotent (the recent event ids are kept), so one taken again after a crash counts once.
 * So the same wakes go out as for a T3 thread: the run's end and `approval-pending`; the user's own prompt pauses the
 * thread's wakes silently, as in a T3 thread.
 */

/** How often the stream drains the hook inbox and looks for changed sessions. */
export const SESSION_TICK_MS = 1000;
/** Prompts kept per session for telling the bot's from the user's (the step-in check reads only new ones). */
export const SESSION_PROMPTS_MAX = 20;
/** Turns, and their last messages, kept per session for the projection. */
const RUNS_MAX = 20;
const MESSAGES_MAX = 5;
/** A hook event's cut: the message's `truncated` and, when the hook counted it, `missingChars`. */
const cutOf = (ev) => (ev.messageTruncated ? { truncated: true, ...(Number.isInteger(ev.messageMissing) ? { missingChars: ev.messageMissing, chars: ev.messageChars } : {}) } : {});
/** Ids of the events applied last, per session (more than one drain takes): one taken again is skipped. */
const APPLIED_MAX = 128;
/**
 * Prompt texts whose count a session keeps (for `#<n>`) beyond the ones the bot sent into it: past this, the count of
 * a text the bot never sent is dropped, the one used longest ago first. Such a count only numbers the user's own
 * repeats, whose ids no sent log has however they are numbered. The count of a text the bot sent is never dropped
 * (numbering it again from 1 would give a user's repeat the id of the bot's prompt), so those grow only as the bot's
 * sent log does.
 */
export const SESSION_PROMPT_COUNTS_MAX = 500;
/**
 * Where a prompt's text is counted (for `#<n>`): the first 64 bits of its digest, so the count of every recent text
 * the session was given can be kept (a forgotten count would give a repeat the id of the bot's first prompt).
 */
const countKey = (digest) => digest.slice("sha256:".length, "sha256:".length + 16);

/** How many prompts of this text (`digest`, promptDigest) the session has had, as far as its hook events said. */
export function sessionPromptCount(rec, digest) {
  return rec?.activity?.promptCounts?.[countKey(String(digest ?? ""))] ?? 0;
}

/** The id of a prompt that is the `n`-th of its text in a session (or in what the bot sent into it). */
export const sessionPromptId = (digest, n) => (n > 1 ? `${digest}#${n}` : digest);

/**
 * The id for the sent log of a prompt `bot` is about to send into a session: its digest, numbered after every
 * earlier prompt of the same text, the bot's (its sent log) and the user's (the session's count), as the session
 * will number it.
 */
export function nextSentPromptId(bot, threadId, text, deps = {}) {
  const digest = promptDigest(text);
  let n = findSession(threadId, deps)?.activity?.promptCounts?.[countKey(digest)] ?? 0;
  for (const id of readSentLog(bot, deps).threads[threadId]?.messages ?? []) {
    if (id === digest) n = Math.max(n, 1);
    else if (typeof id === "string" && id.startsWith(`${digest}#`)) n = Math.max(n, Number(id.slice(digest.length + 1)) || 0);
  }
  return sessionPromptId(digest, n + 1);
}

/** A run's position among the session's turns (the `<n>` of `…:turn:<n>`); 0 for any other id. */
export function sessionRunOrdinal(runId) {
  const m = /:turn:(\d+)$/.exec(String(runId ?? ""));
  return m ? Number(m[1]) : 0;
}

const runIdOf = (rec, turn) => (turn > 0 ? `${rec.threadId}:turn:${turn}` : null);

/** The prompt-count keys of the prompts the bot sent into the session (its sent log's ids for the thread). */
function botSentKeys(rec, deps) {
  const ids = readSentLog(rec.bot, deps).threads[rec.threadId]?.messages ?? [];
  return new Set(ids.filter((id) => typeof id === "string" && id.startsWith("sha256:")).map(countKey));
}

/**
 * The session after one hook event (a new record; `rec` is not changed).
 * @param {object} rec a registry record
 * @param {{ id: string, event: string, at: string, promptId?: string, message?: string, outcome?: string, approval?: object }} ev
 * @param {{ botSent?: () => Set<string> }} [opts] the prompt-count keys of what the bot sent into the session (asked
 *   only when counts must be dropped: those are kept)
 */
export function applyHookEvent(rec, ev, opts = {}) {
  const prev = rec.activity ?? {};
  if (ev.id && (prev.applied ?? []).includes(ev.id)) return rec;
  const a = { turn: 0, approvals: 0, prompts: [], runs: [], messages: [], promptCounts: {}, ...prev };
  a.runs = [...a.runs];
  const running = a.runStatus === "running";
  const startTurn = () => {
    a.turn += 1;
    a.runStatus = "running";
    a.runStartedAt = ev.at;
    a.runEndedAt = null;
    a.runs = [...a.runs, { id: runIdOf(rec, a.turn), status: "running", startedAt: ev.at, completedAt: null }].slice(-RUNS_MAX);
  };
  const endTurn = (status) => {
    a.runStatus = status;
    a.runEndedAt = ev.at;
    const id = runIdOf(rec, a.turn);
    a.runs = a.runs.map((r) => (r.id === id ? { ...r, status, completedAt: ev.at } : r));
  };
  let state = rec.state;
  let changed = true;
  switch (ev.event) {
    case "prompt-submitted": {
      if (!running) startTurn();
      a.latestUserMessageAt = ev.at;
      let id;
      if (ev.promptId) {
        const key = countKey(ev.promptId);
        const n = (a.promptCounts[key] ?? 0) + 1;
        // Last in the object, as the latest used: of the texts the bot never sent, the ones used longest ago go first
        // once there are too many.
        const { [key]: _was, ...rest } = a.promptCounts;
        let over = Object.keys(rest).length + 1 - SESSION_PROMPT_COUNTS_MAX;
        if (over > 0) {
          const sent = opts.botSent?.() ?? new Set();
          for (const old of Object.keys(rest)) {
            if (over <= 0) break;
            if (sent.has(old)) continue;
            delete rest[old];
            over--;
          }
        }
        a.promptCounts = { ...rest, [key]: n };
        id = sessionPromptId(ev.promptId, n);
      } else {
        // No prompt text came with the hook: an id no sent log has, so it reads as the user's.
        id = `hook-event:${ev.id}`;
      }
      a.prompts = [...a.prompts, { id, at: ev.at }].slice(-SESSION_PROMPTS_MAX);
      a.approval = null;
      state = "busy";
      break;
    }
    case "approval-requested":
      // Each hook event is one request (an event applied twice is skipped above): two asks with the same text may be
      // two prompts (the same file edited twice), so each gets its own id and wakes once.
      if (!running) startTurn();
      a.approvals += 1;
      a.approval = { id: `${rec.threadId}:approval:${a.approvals}`, kind: ev.approval?.kind ?? "other", ...(ev.approval?.input === true ? { input: true } : {}), ...(ev.approval?.detail ? { detail: ev.approval.detail } : {}), createdAt: ev.at };
      state = "waiting-approval";
      break;
    case "turn-ended":
      // A second end for a turn already ended says nothing new; an end with no turn seen at all is one turn.
      if (!running && a.turn > 0) {
        changed = false;
        break;
      }
      if (!running) startTurn();
      endTurn(ev.outcome ?? "completed");
      a.approval = null;
      // A hook that cut the message says how much it left out (`messageMissing`), for the wake to say.
      if (ev.message) a.messages = [...a.messages, { runId: runIdOf(rec, a.turn), text: ev.message, at: ev.at, ...cutOf(ev) }].slice(-MESSAGES_MAX);
      state = "idle";
      break;
    case "approval-resolved":
      // Answered where the session runs (any of its clients): the turn goes on, or the end that came first stands.
      if (!a.approval) {
        changed = false;
        break;
      }
      a.approval = null;
      if (state === "waiting-approval") state = running ? "busy" : "idle";
      break;
    case "session-ended":
      if (running) endTurn("interrupted");
      a.approval = null;
      state = "stopped";
      break;
    default:
      changed = false;
  }
  if (ev.id) a.applied = [...(a.applied ?? []), ev.id].slice(-APPLIED_MAX);
  return { ...rec, state, stateAt: changed ? ev.at : rec.stateAt, activity: a };
}

/** The session as a T3 shell thread (lib/wake/derive.js reads these fields). */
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
    // Done is settled, for every backend (isShellThreadSettled): a session archived (or stopped) is done too.
    settledAt: rec.settledAt ?? rec.archivedAt ?? null,
    // A session its CLI no longer has (`goneAt`): its last turn's end still wakes, but no idle reminder or stall check.
    archivedAt: rec.archivedAt ?? rec.goneAt ?? null,
    // So a session only gone from its CLI isn't taken for one archived after its last end (lib/watcher/core/stale.js).
    ...(rec.goneAt && !rec.archivedAt ? { goneAt: rec.goneAt } : {}),
    worktreePath: rec.worktree ?? null,
    branch: rec.branch ?? null,
  };
}

/** The session as a T3 thread projection: its recent turns, prompts, last assistant messages and a pending approval. */
export function sessionProjection(rec) {
  const a = rec.activity ?? {};
  const approval = a.approval;
  return {
    id: rec.threadId,
    runs: (a.runs ?? []).map((r) => ({ ...r })),
    messages: (a.prompts ?? []).map((p) => ({ id: p.id, role: "user", createdBy: "user", createdAt: p.at, updatedAt: p.at })),
    visibleTurnItems: (a.messages ?? []).map((m, position) => ({
      position,
      item: { type: "assistant_message", runId: m.runId, text: m.text, completedAt: m.at, updatedAt: m.at, ...(m.truncated ? { truncated: true, ...(m.missingChars ? { missingChars: m.missingChars, chars: m.chars } : {}) } : {}) },
    })),
    // Where the user answers it (the session's open command), for a backend that takes no answers itself.
    runtimeRequests: approval ? [{ id: approval.id, kind: approval.kind, status: "pending", createdAt: approval.createdAt, ...(rec.open ? { answerIn: rec.open } : {}) }] : [],
    turnItems: approval?.detail ? [{ type: "approval_request", requestId: approval.id, prompt: approval.detail }] : [],
  };
}

const ownSessions = (registry, backend) => Object.values(registry.sessions).filter((r) => isRecord(r) && r.backend === backend);

/**
 * The session reached something that wakes the bot: a turn ended, or an approval came. The watcher must see that
 * state before the session moves on (it only sees each drain's last state).
 */
function reachedWake(before, after) {
  const a = before.activity ?? {};
  const b = after.activity ?? {};
  const ended = b.runStatus !== "running" && b.runStatus != null && (a.runStatus !== b.runStatus || a.turn !== b.turn);
  return ended || Boolean(b.approval && b.approval.id !== a.approval?.id);
}

/**
 * Apply the events waiting in `backend`'s inbox to its sessions. They are taken and applied under the registry's
 * lock, so two watchers apply them in order; their files go once the registry is written (or back, if it wasn't).
 * A session's events are applied up to the first one that wakes the bot (reachedWake); the rest wait for the next
 * drain, so each state the bot is woken for is published (the stream's tick) before the session moves past it.
 * Not while the user has the session (stepped in, taken over): nothing wakes the bot then, and what is held back
 * would come out after a handback as if it were new.
 * @returns {{ applied: number, dropped: number }}
 */
export function ingestHookEvents(backend, deps = {}) {
  // Nothing waiting (the usual case, every second): no lock, no write.
  if (!hasHookEvents(backend)) return { applied: 0, dropped: 0 };
  let claimed = null;
  let applied = 0;
  const done = [];
  try {
    updateSessions((sessions) => {
      const bySession = new Map(Object.values(sessions).filter((r) => isRecord(r) && r.backend === backend).map((r) => [r.sessionId, r]));
      claimed = claimHookEvents(backend, { isKnown: (id) => bySession.has(id), now: deps.now });
      const held = readTakeovers().threads;
      const userHas = (rec) => HELD_STATES.has(held[rec.threadId]?.state);
      const waiting = new Set();
      const later = [];
      for (const ev of claimed.events) {
        if (waiting.has(ev.sessionId)) {
          later.push(ev);
          continue;
        }
        const rec = bySession.get(ev.sessionId);
        const next = applyHookEvent(rec, ev, { botSent: () => botSentKeys(rec, deps) });
        done.push(ev);
        if (next === rec) continue;
        applied++;
        sessions[rec.threadId] = next;
        bySession.set(ev.sessionId, next);
        if (reachedWake(rec, next) && !userHas(rec)) waiting.add(ev.sessionId);
      }
      // Back now, while the lock is held: not applied, so nothing is lost if the write fails.
      claimed.release(later);
    }, deps);
  } catch (e) {
    claimed?.release(done);
    throw e;
  }
  claimed?.commit(done);
  return { applied, dropped: claimed?.dropped ?? 0 };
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
 * `afterTick` runs at the end of each tick, so a backend's own look at its sessions rides on this timer (one timer a
 * lane, not two).
 * @param {{ backend: string, onValues: (values: object[]) => void, log?: Function, timers?: object, tickMs?: number,
 *   now?: () => number, afterTick?: () => void }} deps
 */
export function createSessionStream({ backend, onValues, log = () => {}, timers, tickMs = SESSION_TICK_MS, now, afterTick }) {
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
      const msg = redactedError(e);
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
    afterTick?.();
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
    // Only the stream drains the inbox: each drain's state goes to the watcher before the next one is made.
    snapshot: async () => sessionSnapshot(backend),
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
