import { updateSessions } from "../../state/session-registry.js";
import { takeoverState } from "../../state/takeover-store.js";
import { appLink, connectDaemon } from "./daemon.js";
import { sessionOf } from "./ids.js";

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
 */

/** Why a thread was not let go of: a turn runs on it (it is let go of once the turn ends), or it has a goal. */
export const KEPT_REASONS = Object.freeze({
  "turn-running": "a turn is running on it in the Codex daemon; it is released once that turn ends",
  goal: "it has a Codex goal set, which releasing it now would clear; the Codex daemon lets go of it 30 minutes after its last client leaves",
  "handed-back": "it was handed back before it was released",
});

const IN_USE_RE = /already has an? (active|live local) writer/i;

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

/** `thread/resume` (loads and follows the thread), with the other-app refusal as code `session-in-use`. */
export async function resumeThread(conn, rec, what) {
  try {
    return await conn.request("thread/resume", { threadId: rec.sessionId, excludeTurns: true });
  } catch (e) {
    if (isInUseError(e)) throw inUseError(rec.threadId, what);
    throw e;
  }
}

/**
 * Let the daemon go of the thread now, on an open connection: nothing to do when it isn't loaded; kept while a
 * turn runs or when it has a goal (`reason`, a KEPT_REASONS key). `stillWanted()`, checked right before the thread
 * is archived: false keeps it (`handed-back`). A thread archived but not unarchived again throws, `archived` set.
 * @param {{ stillWanted?: () => boolean }} [opts]
 * @returns {Promise<{ released: boolean, reason?: string }>}
 */
export async function releaseOnConn(conn, sessionId, { stillWanted } = {}) {
  const read = await conn.request("thread/read", { threadId: sessionId, includeTurns: false });
  const status = read?.thread?.status?.type;
  if (status === "notLoaded") return { released: true };
  if (status === "active") return { released: false, reason: "turn-running" };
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
  return { released: true };
}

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
    out = await releaseOnConn(conn, rec.sessionId, { stillWanted: () => takeoverState(threadId, deps)?.state === "taken-over" });
  } finally {
    conn.close();
  }
  const pending = out.reason === "turn-running";
  setReleaseAfterTurn(threadId, pending, deps);
  return { released: out.released, ...(pending ? { pending: true } : {}), ...(out.reason ? { reason: out.reason, note: KEPT_REASONS[out.reason] } : {}), appLink: appLink(rec.sessionId) };
}
