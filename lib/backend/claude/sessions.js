import { findSession, isRecord, isSessionDone, readSessionRegistry } from "../../state/session-registry.js";
import { botThreads, getThread } from "../../state/thread-store.js";
import { createBusyWorktrees } from "../../sessions/busy-worktrees.js";
import { sessionShellThread } from "../../sessions/session-feed.js";
import { noThreadMatch, ambiguousThread } from "../errors.js";
import { UUID_RE } from "../../text.js";

/**
 * The claude backend's sessions in the shared session registry (lib/state/session-registry.js). A bot's thread
 * is one Claude Code background session; its thread id is `claude-<session id>` (the session id is the full UUID
 * the CLI's `--resume` takes and its hooks report), so the id says which backend runs it without any I/O.
 */

export const BACKEND = "claude";
const PREFIX = `${BACKEND}-`;
const SHORT_MIN = 4;

/** The thread id of the session with this CLI session id. */
export const threadIdFor = (sessionId) => `${PREFIX}${sessionId}`;

/** Whether `id` is a full thread id of this backend (no I/O). */
export const ownsThreadId = (id) => typeof id === "string" && id.startsWith(PREFIX) && UUID_RE.test(id.slice(PREFIX.length));

/** The registry record of one of this backend's threads; throws code "no-thread-match" when there is none. */
export function sessionOf(threadId) {
  const rec = findSession(threadId);
  if (!rec || rec.backend !== BACKEND) {
    const err = new Error(`No Claude Code session is thread ${threadId}`);
    err.code = "no-thread-match";
    throw err;
  }
  return rec;
}

const ownRecords = () => Object.values(readSessionRegistry().sessions).filter((r) => isRecord(r) && r.backend === BACKEND);

/**
 * A full thread id from what was typed: the thread id itself, or the start (at least 4 characters, any case) of
 * the session id (the short id `claude agents` shows is its first 8). The bot's own sessions are looked at
 * first; it must match one thread.
 */
export function resolveThreadId(raw, { bot } = {}) {
  const typed = String(raw ?? "").trim();
  const own = ownRecords();
  if (own.some((r) => r.threadId === typed)) return typed;
  const want = typed.toLowerCase().replace(new RegExp(`^${PREFIX}`), "");
  if (want.length < SHORT_MIN) throw noThreadMatch(typed);
  const matches = (list) => list.filter((r) => r.sessionId.toLowerCase().startsWith(want));
  const wantBot = typeof bot === "string" ? bot.toLowerCase() : null;
  const mine = wantBot ? matches(own.filter((r) => r.bot.toLowerCase() === wantBot)) : [];
  const found = mine.length ? mine : matches(own);
  if (found.length > 1) throw ambiguousThread(typed, found.map((r) => r.threadId));
  if (!found.length) throw noThreadMatch(typed);
  return found[0].threadId;
}

/** The neutral thread summary (lib/backend/index.js `threads`) of a record; `model` from the thread store. */
export function threadSummary(rec) {
  const shell = sessionShellThread(rec);
  const logged = getThread(rec.threadId);
  return {
    id: rec.threadId,
    title: rec.name ?? null,
    projectId: null,
    status: shell.status,
    settled: rec.settledAt != null,
    archived: rec.archivedAt != null,
    instanceId: BACKEND,
    model: logged?.model ?? null,
    worktreePath: rec.worktree ?? null,
    branch: rec.branch ?? null,
    open: rec.open ?? null,
    // Whether a settle turned its Remote Control off (lib/backend/claude/rc-settle.js): `{ state, reason? }`, or null.
    remoteControl: rec.claude?.remoteControlOff ? { state: rec.claude.remoteControlOff.state, ...(rec.claude.remoteControlOff.reason ? { reason: rec.claude.remoteControlOff.reason } : {}) } : null,
  };
}

/** Every session's summary; archived ones only with `archived`. */
export function listThreads({ archived = false } = {}) {
  return ownRecords()
    .filter((r) => archived || r.archivedAt == null)
    .map(threadSummary);
}

/**
 * Which worktrees must not be reused for another branch (lib/worktree/prepare.js `resolveBusy`): this bot's
 * claims, every Claude Code session on one that is not settled or archived (any bot's), and every worktree this
 * bot logged a thread on another backend for (that backend can't be asked from here, so it counts as held). A bot's
 * worktrees hold only that bot's threads, so with these every thread that may be on one is known (`threadsChecked`).
 */
export async function resolveBusyWorktrees(botId, deps = {}) {
  const { hold, released, result } = createBusyWorktrees(botId, deps);
  for (const rec of ownRecords()) {
    // Settled or archived lets go, but not while a turn still runs or an approval waits (sessionHoldsWorktree's rule).
    if (!rec.worktree || (isSessionDone(rec) && rec.state !== "busy" && rec.state !== "waiting-approval")) continue;
    if (released(rec)) continue;
    hold(rec.worktree, `Claude Code session ${rec.threadId} is not settled (${rec.state})`);
  }
  for (const rec of botThreads(botId, deps)) {
    // A Settled record has let go of its worktree.
    if (!rec?.worktreePath || rec.backend === BACKEND || rec.state === "settled") continue;
    hold(rec.worktreePath, `logged ${rec.backend ?? "t3"} thread ${rec.threadId} (its backend isn't asked here)`);
  }
  return result();
}
