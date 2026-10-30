import { withFileLockAsync } from "../../json-store.js";
import { sessionSendLockFile } from "../../paths.js";
import { findSession, updateSessions } from "../../state/session-registry.js";
import { takeoverState } from "../../state/takeover-store.js";
import { appLink, connectDaemon } from "./daemon.js";
import { sessionOf, threadIdOf } from "./ids.js";

/**
 * A Codex thread's writer: the one Codex process that has the thread loaded holds its writer lock
 * (`<CODEX_HOME>/thread-writer-locks/<id>.lock`), and any other process that loads it is refused with "already has
 * an active writer". The ChatGPT desktop app runs Codex threads in its own app-server, so while the daemon has a
 * bot's thread loaded the app shows it read-only ("This is open in another app"), and while the app has it loaded
 * the daemon can't (the bot's commands get code `session-in-use`).
 *
 * The daemon unloads a thread on its own only once no client has followed it for 30 minutes (the watcher follows a
 * session only while its turn runs, live.js), and the app-server protocol has no request that unloads one, except
 * archiving it. So letting go of a thread now (`takeover`, `stop`) archives it and unarchives it at once: the
 * daemon unloads it, the lock is free, and the thread is back where it was (its history and name kept). That is
 * done only while no turn runs, and never on a thread with a Codex goal (archiving clears it). A `codex resume
 * --remote` window open on the thread stays open but stops following it; the same command opens it again.
 *
 * A settled session's thread is archived in the app for good (settle.js), so letting go of one is archiving it. Every
 * change to a thread's archive state, and a send's resume and turn start, runs holding the session's lock
 * (withArchiveLock, across processes), each reading the thread's status and the settled mark afresh inside it: an
 * archive never lands on a turn a send has just started, and a release never unarchives a thread settled before it
 * took the lock. A settle sets its mark before it takes the lock to archive, and an unsettle clears the mark under the
 * lock before it unarchives, so whichever comes last leaves the app matching the mark.
 */

/**
 * Run `fn` holding the session's lock (lib/paths.js sessionSendLockFile: the lock a send into it takes too), so its
 * archive state changes, and turns start on it, one at a time across processes. `lockWaitMs`: how long to wait for it
 * (default json-store's), after which it throws.
 */
export const withArchiveLock = (threadId, fn, { lockWaitMs } = {}) =>
  withFileLockAsync(sessionSendLockFile(threadId), fn, lockWaitMs === undefined ? {} : { lockWaitMs });

/** Why a thread was not let go of: a turn runs on it (it is let go of once the turn ends), or it has a goal. */
export const KEPT_REASONS = Object.freeze({
  "turn-running": "a turn is running on it in the Codex daemon; it is released once that turn ends",
  goal: "it has a Codex goal set, which releasing it now would clear; the Codex daemon lets go of it 30 minutes after its last client leaves",
  "handed-back": "it was handed back before it was released",
});

const IN_USE_RE = /already has an? (active|live local) writer/i;
/** The daemon's refusal of `thread/resume` on an archived thread ("session <id> is archived. Run `codex unarchive`…"). */
const ARCHIVED_RE = /\bis archived\b/i;
/** Its refusal of `thread/archive` on a thread with no live rollout (archived already, or not there at all)… */
const NO_ROLLOUT_RE = /no rollout found/i;
/** …and of `thread/unarchive` on one with no archived rollout (not archived, or not there at all). */
const NO_ARCHIVED_ROLLOUT_RE = /no archived rollout found/i;

/** Whether the daemon refused a thread because another process has it loaded (the ChatGPT app, a `codex` of its own). */
export const isInUseError = (e) => IN_USE_RE.test(String(e?.message ?? ""));

/** Refused because another app has the thread: code `session-in-use`, nothing sent. */
export function inUseError(threadId, what = "nothing was sent") {
  const err = new Error(
    `Session ${threadId} is open in another app (the ChatGPT app, or a codex run outside the Codex daemon), which holds it while it is open there: ${what}. Close it there, or wait until that app lets go of it.`,
  );
  err.code = "session-in-use";
  return err;
}

/** Refused because the thread is archived in the ChatGPT app: code `session-archived`, nothing sent. */
export function archivedError(threadId, what = "nothing was sent") {
  const err = new Error(
    `Session ${threadId} is archived in the ChatGPT app (settling a Codex thread archives it there): ${what}. Reactivate it first (\`unsettle\`), or unarchive it in the app.`,
  );
  err.code = "session-archived";
  return err;
}

/**
 * `thread/resume` (loads and follows the thread), with the other-app refusal as code `session-in-use` and the
 * archived one as `session-archived`.
 */
export async function resumeThread(conn, rec, what) {
  try {
    return await conn.request("thread/resume", { threadId: rec.sessionId, excludeTurns: true });
  } catch (e) {
    if (isInUseError(e)) throw inUseError(rec.threadId, what);
    if (ARCHIVED_RE.test(String(e?.message ?? ""))) throw archivedError(rec.threadId, what);
    throw e;
  }
}

/** The session's settled mark, read again from the registry now. */
const settledNow = (sessionId, deps) => findSession(threadIdOf(sessionId), deps)?.settledAt != null;

/**
 * Archive the thread in the app (`thread/archive`: the daemon unloads it, interrupting a running turn, so the
 * callers do it only between turns). One archived already counts: the daemon has no live rollout for it then, but
 * still reads it (a thread it has no record of at all fails that read, and so this).
 */
export async function archiveThread(conn, sessionId) {
  try {
    await conn.request("thread/archive", { threadId: sessionId });
  } catch (e) {
    if (!NO_ROLLOUT_RE.test(String(e?.message ?? ""))) throw e;
    await conn.request("thread/read", { threadId: sessionId, includeTurns: false });
  }
}

/**
 * Unarchive the thread in the app (`thread/unarchive`); one not archived counts, as for archiveThread. A loaded
 * thread is never archived (archiving unloads it), and Codex refuses to unarchive one some process has loaded
 * ("already has an active writer"), so a thread the daemon reports loaded, or another app holds, is left as it is.
 */
export async function unarchiveThread(conn, sessionId) {
  const read = await conn.request("thread/read", { threadId: sessionId, includeTurns: false });
  if (read?.thread?.status?.type !== "notLoaded") return;
  try {
    await conn.request("thread/unarchive", { threadId: sessionId });
  } catch (e) {
    if (!NO_ARCHIVED_ROLLOUT_RE.test(String(e?.message ?? "")) && !isInUseError(e)) throw e;
  }
}

/**
 * Let the daemon go of the thread now, on an open connection: kept while a turn runs (`reason`, a KEPT_REASONS
 * key). A settled session's thread is archived for good (`archived: true`), loaded or not, goal or not. Any other
 * thread: nothing to do when it isn't loaded; kept when it has a goal; `stillWanted()`, checked right before the
 * thread is archived: false keeps it (`handed-back`). A thread archived but not unarchived again throws, `archived`
 * set. All of it holding the session's lock (withArchiveLock), the status and the mark read inside it.
 * @param {{ stillWanted?: () => boolean, lockWaitMs?: number, deps?: object }} [opts] `lockWaitMs`: how long to wait for
 *   the lock (withArchiveLock); `deps`: where the registry is (tests)
 * @returns {Promise<{ released: boolean, archived?: boolean, reason?: string }>}
 */
export function releaseOnConn(conn, sessionId, { stillWanted, lockWaitMs, deps = {} } = {}) {
  return withArchiveLock(threadIdOf(sessionId), () => releaseLocked(conn, sessionId, stillWanted, deps), { lockWaitMs });
}

async function releaseLocked(conn, sessionId, stillWanted, deps) {
  const read = await conn.request("thread/read", { threadId: sessionId, includeTurns: false });
  const status = read?.thread?.status?.type;
  if (status === "active") return { released: false, reason: "turn-running" };
  if (settledNow(sessionId, deps)) {
    // Archived for good (a Codex goal on it goes, as with an archive in the app).
    await archiveThread(conn, sessionId);
    return { released: true, archived: true };
  }
  if (status === "notLoaded") return { released: true };
  const goal = await conn.request("thread/goal/get", { threadId: sessionId });
  if (goal?.goal) return { released: false, reason: "goal" };
  if (stillWanted && !stillWanted()) return { released: false, reason: "handed-back" };
  await conn.request("thread/archive", { threadId: sessionId });
  try {
    await conn.request("thread/unarchive", { threadId: sessionId });
  } catch {
    try {
      await conn.request("thread/unarchive", { threadId: sessionId });
    } catch (e) {
      const err = new Error(`Codex archived thread ${sessionId} to let go of it but did not unarchive it (${e?.message ?? e}): unarchive it in the ChatGPT app's archived chats`);
      err.code = "codex-rejected";
      err.archived = true;
      throw err;
    }
  }
  // Settled meanwhile (a settle that couldn't reach the daemon left its archive to whoever lets go of the thread next).
  if (settledNow(sessionId, deps)) {
    await archiveThread(conn, sessionId);
    return { released: true, archived: true };
  }
  return { released: true };
}

/**
 * Whether a settled session's archive is still owed after a release (`out`: what releaseOnConn returned): settled
 * now, and not archived by it. A caller done with a release keeps the session marked then, instead of clearing a
 * deferred archive a settle queued while the release ran.
 */
export const archiveOwed = (threadId, out, deps = {}) => findSession(threadId, deps)?.settledAt != null && out?.archived !== true;

/** Mark (or clear) the session to be let go of once its running turn ends (the watcher does it, live.js). */
export function setReleaseAfterTurn(threadId, on, deps = {}) {
  updateSessions((sessions) => {
    const rec = sessions[threadId];
    if (!rec || Boolean(rec.codex?.releaseAfterTurn) === on) return;
    const { releaseAfterTurn: _drop, ...rest } = rec.codex ?? {};
    rec.codex = on ? { ...rest, releaseAfterTurn: true } : rest;
  }, deps);
}

/**
 * `handoff.release`: the user takes the session over, so the daemon lets go of it now (the ChatGPT app can then
 * continue it), or once its running turn ends. `appLink` opens it in the app.
 * @returns {Promise<{ released: boolean, pending?: boolean, reason?: string, note?: string, appLink: string }>}
 */
export async function releaseSession(_session, threadId, deps = {}) {
  const rec = sessionOf(threadId, deps);
  let conn;
  try {
    conn = await (deps.connect ?? connectDaemon)({ ...(deps.connectOpts ?? {}), start: false });
  } catch (e) {
    // No daemon running: nothing holds the thread.
    if (e?.notRunning) return { released: true, appLink: appLink(rec.sessionId) };
    throw e;
  }
  let out;
  try {
    // Handed back while this ran: kept (the bot has it again).
    out = await releaseOnConn(conn, rec.sessionId, { stillWanted: () => takeoverState(threadId, deps)?.state === "taken-over", deps });
  } finally {
    conn.close();
  }
  const pending = out.reason === "turn-running";
  setReleaseAfterTurn(threadId, pending || archiveOwed(threadId, out, deps), deps);
  return { released: out.released, ...(pending ? { pending: true } : {}), ...(out.reason ? { reason: out.reason, note: KEPT_REASONS[out.reason] } : {}), appLink: appLink(rec.sessionId) };
}
