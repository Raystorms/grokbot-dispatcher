import { redactSecrets } from "../../redact.js";
import { markSession, updateSessions } from "../../state/session-registry.js";
import { connectDaemon } from "./daemon.js";
import { sessionOf } from "./ids.js";
import { isInUseError, releaseOnConn, setReleaseAfterTurn, unarchiveThread, withArchiveLock } from "./writer.js";

/**
 * Settling a Codex session archives its thread in the ChatGPT app, and unsettling it (the setup page's Reactivate)
 * unarchives it, so the app's Codex section shows what the dispatcher shows. The archive is Codex's own
 * (`thread/archive`, which the app's own Archive runs too): the thread's history and name are kept, it is still read
 * by `read`, `thread` and the watcher (`thread/read` and `thread/turns/list` read an archived thread), and only
 * loading it (`thread/resume`: a send, compact or approve) is refused until it is unarchived.
 *
 * Archiving a thread unloads it, which interrupts a running turn, so a thread settled mid-turn is archived once that
 * turn ends; and when the daemon can't be reached, or another app (the ChatGPT app) has the thread open, the
 * archive waits too. Either way the settled mark is set at once
 * and the session is marked to be let go of (writer.js setReleaseAfterTurn), which for a settled session means
 * archived: the watcher follows a session so marked, connects to the daemon (starting it), and archives it once no
 * turn runs (live.js). Archiving an archived thread is a no-op, so nothing is done twice.
 *
 * Unsettling clears the marks, then unarchives, both under the session's lock, which every archive (a settle's, the
 * watcher's deferred one, a release's) and a send's turn start take too, each reading the mark and the thread's status
 * afresh inside it (writer.js): an archive never lands on a turn just started, and none undoes a later settle or
 * unsettle. When the daemon can't be reached or doesn't answer, the session
 * is settled again and unsettle fails: it never stands reactivated with its thread left archived for want of a
 * daemon. One Codex refuses (deleted there, say) is reactivated all the same, the refusal in `app.error`.
 */

const failed = (e) => redactSecrets(e?.message ?? String(e));

/**
 * `settle`: the settled mark, and the thread archived in the app now or (`pending`) once its turn has ended or the
 * daemon can be reached. `app.archived`: whether it is archived in the app now.
 * @returns {Promise<{ settled: true, app: { archived: boolean, pending?: true, reason?: string, note?: string, error?: string } }>}
 */
export async function settleSession(_session, threadId, deps = {}) {
  const rec = sessionOf(threadId, deps);
  const out = markSession(threadId, "settledAt", true, deps);
  const later = (extra) => {
    setReleaseAfterTurn(threadId, true, deps);
    return { ...out, app: { archived: false, pending: true, ...extra } };
  };
  let conn;
  try {
    conn = await (deps.connect ?? connectDaemon)({ ...(deps.connectOpts ?? {}) });
  } catch (e) {
    return later({ error: failed(e), note: "the Codex daemon could not be reached: the watcher archives the thread once it can" });
  }
  try {
    const got = await releaseOnConn(conn, rec.sessionId, { deps });
    if (got.reason === "turn-running") return later({ reason: got.reason, note: "a turn is running on it (archiving would interrupt it): the watcher archives the thread once that turn ends" });
    return { ...out, app: { archived: got.archived === true } };
  } catch (e) {
    if (isInUseError(e)) return later({ reason: "in-use", note: "it is open in another app (the ChatGPT app): the watcher archives the thread once that app lets go of it" });
    // Refused by Codex otherwise (the thread deleted there, say): said, not tried again.
    if (e?.code === "codex-rejected") return { ...out, app: { archived: false, error: failed(e) } };
    return later({ error: failed(e), note: "the Codex daemon could not be reached: the watcher archives the thread once it can" });
  } finally {
    conn.close();
  }
}

/**
 * `unsettle`: the settled mark cleared (and `stop`'s archive mark: reactivated, the session is active again) and the
 * thread unarchived in the app. Fails, the session settled again, when the daemon can't be reached.
 * @returns {Promise<{ settled: false, app: { archived: false | null, error?: string } }>} `archived` null: Codex refused
 */
export async function unsettleSession(_session, threadId, deps = {}) {
  const rec = sessionOf(threadId, deps);
  // Connected first: a daemon that can't be reached leaves the session as it was.
  const conn = await (deps.connect ?? connectDaemon)({ ...(deps.connectOpts ?? {}) });
  try {
    return await reactivateOnConn(conn, rec, deps);
  } finally {
    conn.close();
  }
}

/**
 * unsettle on an open connection, holding the session's lock (writer.js withArchiveLock): the marks cleared, then the
 * thread unarchived. A `send` into a settled session runs it too (reactivateLocked, under the lock it holds already).
 */
function reactivateOnConn(conn, rec, deps = {}) {
  return withArchiveLock(rec.threadId, () => reactivateLocked(conn, rec, deps));
}

/** reactivateOnConn for a caller holding the session's lock. */
export async function reactivateLocked(conn, rec, deps = {}) {
  const { threadId } = rec;
  const before = updateSessions((sessions) => {
    const now = sessions[threadId];
    if (!now) return null;
    const kept = { settledAt: now.settledAt ?? null };
    delete now.settledAt;
    delete now.archivedAt;
    return kept;
  }, deps);
  try {
    await unarchiveThread(conn, rec.sessionId);
  } catch (e) {
    if (e?.code === "codex-rejected") return { settled: false, app: { archived: null, error: failed(e) } };
    if (before?.settledAt) {
      updateSessions((sessions) => {
        const now = sessions[threadId];
        if (now) now.settledAt ??= before.settledAt;
      }, deps);
      // Archived (or about to be) as before: a deferred archive the watcher dropped meanwhile is asked for again.
      setReleaseAfterTurn(threadId, true, deps);
    }
    e.message = `${e.message} (thread ${threadId} was not unarchived in the ChatGPT app, so it stays settled)`;
    throw e;
  }
  return { settled: false, app: { archived: false } };
}
