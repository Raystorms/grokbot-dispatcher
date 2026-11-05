import { statSync } from "node:fs";
import { sessionRegistryPath } from "../paths.js";
import { readJsonSafe, updateJsonFile } from "../json-store.js";
import { pathsEqual } from "../worktree/paths.js";

/**
 * The CLI sessions the bots started on a CLI backend (a backend whose threads are sessions of a coding CLI the
 * user can open and watch), in ~/.grokbot-dispatcher/cli-sessions.json:
 * `{ "sequence": <n>, "sessions": { "<threadId>": <record> } }`. T3 threads are never in it.
 *
 * A record is what the `sessions` view lists ({ threadId, bot, backend, sessionId, name, worktree, branch, open,
 * startedAt, state, stateAt }; `open` is the CLI's own command that opens the session live for the user, e.g.
 * `claude attach <id>`) plus `settledAt` / `archivedAt` (the bot settled or archived the thread), `activity`, the turn
 * bookkeeping the session feed keeps from the CLI's hook events (lib/sessions/session-feed.js), and what the backend
 * keeps for itself under its own name (e.g. `codex`). `threadId` is the id the bot's commands and the thread store use;
 * `sessionId` is the CLI's own id for the session, the one its hooks report. Every change bumps `sequence` and stamps
 * the changed record's `seq` with it, so the watcher can tell newer versions from older ones.
 * No session is dropped on a timer: a finished one (settled or archived, as a `stop` leaves it) stays, so the bot can
 * send into it again from the watcher's Settled section. To keep the file small, a finished session with no turn
 * running is slimmed to what that reuse needs (slimFinished).
 */

/** A session's last known state: a turn running, nothing running, waiting on an approval, the CLI process gone. */
export const SESSION_STATES = Object.freeze(["busy", "idle", "waiting-approval", "stopped"]);

/** Event ids a finished session keeps (one taken again after a crash is still skipped; few can be in flight). */
const FINISHED_APPLIED_MAX = 16;

/** Ids the registry keeps: what a CLI uses for a session id (UUIDs, `name:uuid`), nothing that reads as a path. */
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const BACKEND_RE = /^[a-z][a-z0-9-]{0,39}$/;
const TEXT_MAX = 300;
/** An open command holds a worktree path or two. */
const COMMAND_MAX = 1000;

const empty = () => ({ sequence: 0, sessions: {} });

function registryFile(deps = {}) {
  return deps.registryFile ?? sessionRegistryPath();
}

function shape(data) {
  const sessions = data && typeof data.sessions === "object" && data.sessions && !Array.isArray(data.sessions) ? data.sessions : {};
  const sequence = Number.isInteger(data?.sequence) && data.sequence >= 0 ? data.sequence : 0;
  return { sequence, sessions };
}

/** file -> { id, data }: the last parse of the file, while the file is the same one (see fileIdentity). */
const parsed = new Map();

/**
 * What tells one version of the file from the next: every write renames a new file over it (lib/json-store.js), so
 * its inode changes with each write, and its mtime and size with nearly every one. Null when it is missing.
 */
function fileIdentity(file) {
  try {
    const st = statSync(file);
    return `${st.ino}:${st.mtimeMs}:${st.size}`;
  } catch {
    return null;
  }
}

/**
 * The whole registry (lockless; a missing or damaged file reads as empty). The watcher reads it every second (each
 * CLI backend's stream), so the parse is kept until the file changes. Treat what it returns as read-only: changes
 * go through updateSessions, which reads the file itself.
 */
export function readSessionRegistry(deps = {}) {
  const file = registryFile(deps);
  const id = fileIdentity(file);
  const kept = parsed.get(file);
  if (id !== null && kept?.id === id) return kept.data;
  const data = shape(readJsonSafe(file, empty));
  if (id !== null) parsed.set(file, { id, data });
  else parsed.delete(file);
  return data;
}

/** The registry's public view of one record (what the `sessions` view lists). */
export function sessionSummary(rec) {
  return {
    threadId: rec.threadId,
    bot: rec.bot,
    backend: rec.backend,
    sessionId: rec.sessionId,
    name: rec.name ?? null,
    worktree: rec.worktree ?? null,
    branch: rec.branch ?? null,
    open: rec.open ?? null,
    startedAt: rec.startedAt ?? null,
    state: rec.state,
    stateAt: rec.stateAt ?? null,
  };
}

/**
 * The sessions, oldest first, as summaries; `bot` (case-insensitive) and `backend` filter them.
 * @param {{ bot?: string, backend?: string }} [filter]
 */
export function listSessions({ bot, backend } = {}, deps = {}) {
  const wantBot = typeof bot === "string" && bot ? bot.toLowerCase() : null;
  return Object.values(readSessionRegistry(deps).sessions)
    .filter((r) => isRecord(r) && (!wantBot || r.bot.toLowerCase() === wantBot) && (!backend || r.backend === backend))
    .sort((a, b) => String(a.startedAt ?? "").localeCompare(String(b.startedAt ?? "")))
    .map(sessionSummary);
}

/** The full record of the session the bots know as `threadId`, or null (a T3 thread: always null). */
export function findSession(threadId, deps = {}) {
  if (typeof threadId !== "string" || !threadId) return null;
  const rec = readSessionRegistry(deps).sessions[threadId];
  return isRecord(rec) && rec.threadId === threadId ? rec : null;
}

/** A well-formed record (one a hand edit broke is skipped by every reader). */
export function isRecord(rec) {
  return (
    Boolean(rec) &&
    typeof rec === "object" &&
    typeof rec.threadId === "string" &&
    typeof rec.bot === "string" &&
    rec.bot !== "" &&
    typeof rec.backend === "string" &&
    typeof rec.sessionId === "string" &&
    SESSION_STATES.includes(rec.state)
  );
}

/**
 * A finished session (done, no turn running) slimmed to what its reuse needs, or `rec` itself when it is not finished
 * or already slim. Kept: everything outside `activity` (the backend's own bookkeeping too: codex settings and the
 * turn keys it reported, so a catch-up after a send reports no old turn again), and of `activity` the turn and
 * approval counters (run and approval ids go on from them), the prompt counts (a repeat is still told from the bot's
 * prompt), the last run's status and times (the thread looks the same to the watcher, so it isn't woken again for
 * it), its last run and message (a final wake's result), and the last FINISHED_APPLIED_MAX applied event ids. Dropped:
 * the prompt list, older runs and messages, and an approval (none is pending once the turn has ended).
 */
export function slimFinished(rec) {
  const a = rec?.activity;
  if (!isSessionDone(rec) || !a || typeof a !== "object") return rec;
  if (rec.state === "busy" || rec.state === "waiting-approval" || a.runStatus === "running") return rec;
  const last = (list, n = 1) => (Array.isArray(list) ? list.slice(-n) : []);
  const slim = {
    ...a,
    prompts: [],
    runs: last(a.runs),
    messages: last(a.messages),
    applied: last(a.applied, FINISHED_APPLIED_MAX),
    approval: null,
  };
  return JSON.stringify(slim) === JSON.stringify(a) ? rec : { ...rec, activity: slim };
}

/**
 * The session is done for the watcher: settled, or archived (a CLI backend's `stop` archives it, and the bot's next
 * send takes that off again). The watcher moves a done session to its Settled section (lib/watcher/core/retire.js)
 * and neither polls nor checks it.
 */
export const isSessionDone = (rec) => rec?.settledAt != null || rec?.archivedAt != null;

/**
 * Whether a session still holds its worktree: not stopped, and either not done (settled or archived) or still in a
 * turn or waiting on an approval (a settle marks it at once and lets its running turn end).
 */
export const sessionHoldsWorktree = (rec) =>
  Boolean(rec) && rec.state !== "stopped" && (!isSessionDone(rec) || rec.state === "busy" || rec.state === "waiting-approval");

/**
 * The sessions of `backend`, any bot's, whose worktree is `wtPath` and that `holds` says still hold it, as a
 * backend's `worktrees.holders` reports them.
 * @param {{ backend: string, path: string, holds: (rec: object) => boolean, label: string }} opts
 * @returns {{ holders: { threadId: string, reason: string }[], checked: true }}
 */
export function sessionWorktreeHolders({ backend, path: wtPath, holds, label }, deps = {}) {
  const holders = Object.values(readSessionRegistry(deps).sessions)
    .filter((r) => isRecord(r) && r.backend === backend && r.worktree && pathsEqual(r.worktree, wtPath) && holds(r))
    .map((r) => ({ threadId: r.threadId, reason: `${label} ${r.threadId} ${isSessionDone(r) ? "is settled but its turn has not ended" : "is not settled"} (${r.state})` }));
  return { holders, checked: true };
}

/**
 * Set or clear a session's settled or archived mark (`field`: "settledAt" | "archivedAt"): the claude backend's
 * `settle`, `unsettle`, `archive` and `unarchive`, and the codex backend's `settle` (lib/backend/codex/settle.js,
 * which also archives the thread in the ChatGPT app). Settling ends the watcher's tracking, as for a T3 thread,
 * and frees its worktree for reuse. Returns `{ settled }` or `{ archived }`; a session the registry doesn't have throws
 * code `no-thread-match`.
 */
export function markSession(threadId, field, on, deps = {}) {
  return updateSessions((sessions, nowIso) => {
    const rec = sessions[threadId];
    if (!rec) {
      const err = new Error(`No session is thread ${threadId}`);
      err.code = "no-thread-match";
      throw err;
    }
    if (on) rec[field] = rec[field] ?? nowIso;
    else delete rec[field];
    return { [field === "settledAt" ? "settled" : "archived"]: Boolean(on) };
  }, deps);
}

/**
 * Archive the session (`on`: its `stop`) or take the archive mark off (the bot sends into it again). Nothing is
 * written when it already is so.
 */
export function markSessionArchived(threadId, on, deps = {}) {
  if (Boolean(findSession(threadId, deps)?.archivedAt) === Boolean(on)) return;
  updateSessions((sessions, nowIso) => {
    const rec = sessions[threadId];
    if (!rec) return;
    if (on) rec.archivedAt ??= nowIso;
    else delete rec.archivedAt;
  }, deps);
}

const clip = (v, max = TEXT_MAX) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
const isoOr = (v, fallback) => (typeof v === "string" && Number.isFinite(Date.parse(v)) ? new Date(Date.parse(v)).toISOString() : fallback);

/**
 * Locked read-modify-write of every session: `fn(sessions, nowIso)` changes `sessions` (threadId -> record) in
 * place. Each record it added or changed gets the next `sequence` as its `seq`; a finished session is slimmed
 * (slimFinished). Nothing is dropped on a timer. Returns what `fn` returned.
 * @param {(sessions: Record<string, object>, nowIso: string) => unknown} fn
 * @param {{ now?: () => number, registryFile?: string }} [deps]
 */
export function updateSessions(fn, deps = {}) {
  const nowMs = deps.now ? deps.now() : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  return updateJsonFile(
    registryFile(deps),
    (data) => {
      const { sequence, sessions } = shape(data);
      const before = new Map(Object.entries(sessions).map(([id, r]) => [id, JSON.stringify(r)]));
      const result = fn(sessions, nowIso);
      let seq = sequence;
      for (const [id, rec] of Object.entries(sessions)) {
        if (!isRecord(rec)) continue;
        const slim = slimFinished(rec);
        if (slim !== rec) sessions[id] = slim;
        if (before.get(id) !== JSON.stringify(sessions[id])) sessions[id].seq = ++seq;
      }
      // A removal is a change too: the watcher drops the thread once it sees the new sequence.
      if (seq === sequence && [...before.keys()].some((id) => !Object.hasOwn(sessions, id))) seq++;
      data.sequence = seq;
      data.sessions = sessions;
      return result;
    },
    { ...deps, empty },
  );
}

/**
 * Record a session a bot started (a CLI backend's launch or fork). Recording the same session again (same
 * thread, backend and session id) updates its name, worktree, branch and state and keeps its activity; a
 * thread id already used by another session is refused.
 * @param {{ bot: string, backend: string, threadId?: string, sessionId: string, name?: string, worktree?: string,
 *   branch?: string, open?: string, startedAt?: string, state?: string }} spec `threadId` defaults to `sessionId`; `state`
 *   to "busy" (a session starts on the bot's first prompt); `open`: the command the user runs to open it live
 * @returns {object} the stored record
 */
export function recordSession(spec, deps = {}) {
  const { bot, backend, sessionId } = spec ?? {};
  const threadId = spec?.threadId ?? sessionId;
  if (typeof bot !== "string" || !bot.trim()) throw new Error("A session needs the bot that started it");
  if (typeof backend !== "string" || !BACKEND_RE.test(backend)) throw new Error("A session needs its backend's name");
  if (typeof sessionId !== "string" || !ID_RE.test(sessionId)) throw new Error("A session needs the CLI's session id");
  if (typeof threadId !== "string" || !ID_RE.test(threadId)) throw new Error("A session's thread id may hold only letters, digits and . _ : -");
  const state = spec.state ?? "busy";
  if (!SESSION_STATES.includes(state)) throw new Error(`A session's state is one of ${SESSION_STATES.join(", ")}`);
  return updateSessions((sessions, nowIso) => {
    const prev = sessions[threadId];
    if (isRecord(prev) && (prev.backend !== backend || prev.sessionId !== sessionId)) {
      throw new Error(`Thread ${threadId} is already the ${prev.backend} session ${prev.sessionId}`);
    }
    // A hook event names only its session: one session must be one thread.
    const other = Object.values(sessions).find((r) => isRecord(r) && r.threadId !== threadId && r.backend === backend && r.sessionId === sessionId);
    if (other) throw new Error(`The ${backend} session ${sessionId} is already thread ${other.threadId}`);
    const same = isRecord(prev);
    sessions[threadId] = {
      threadId,
      bot: bot.trim(),
      backend,
      sessionId,
      name: clip(spec.name),
      worktree: clip(spec.worktree),
      branch: clip(spec.branch),
      open: clip(spec.open, COMMAND_MAX),
      startedAt: same ? prev.startedAt : isoOr(spec.startedAt, nowIso),
      state,
      stateAt: same && prev.state === state ? prev.stateAt : nowIso,
      ...(same && prev.settledAt ? { settledAt: prev.settledAt } : {}),
      ...(same && prev.archivedAt ? { archivedAt: prev.archivedAt } : {}),
      ...(same && prev.activity ? { activity: prev.activity } : {}),
    };
    return sessions[threadId];
  }, deps);
}
