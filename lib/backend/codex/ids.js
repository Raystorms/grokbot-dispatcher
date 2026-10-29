import { recordBackend } from "../default.js";
import { readThreadLog } from "../../state/thread-log.js";
import { findSession, isRecord, readSessionRegistry } from "../../state/session-registry.js";
import { BACKEND } from "./feed.js";

/**
 * Thread ids of the codex backend: `codex-<Codex thread id>` (a UUID), so the id says which backend runs it (no
 * `:`, which T3's ids have) and the Codex id, the one `codex resume` takes, is the rest. A short id is the start of
 * the Codex id (or of the whole id), at least SHORT_MIN characters.
 */

export const PREFIX = `${BACKEND}-`;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const FULL_RE = new RegExp(`^${PREFIX}${UUID}$`, "i");
const SESSION_RE = new RegExp(`^${UUID}$`, "i");
const SHORT_MIN = 4;

export const threadIdOf = (sessionId) => `${PREFIX}${String(sessionId).toLowerCase()}`;
export const sessionIdOf = (threadId) => String(threadId).slice(PREFIX.length);
export const isThreadId = (id) => FULL_RE.test(String(id ?? ""));
export const isSessionId = (id) => SESSION_RE.test(String(id ?? ""));

/** The registry record of a thread of this backend's, or an error with code `no-thread-match`. */
export function sessionOf(threadId, deps = {}) {
  const rec = findSession(threadId, deps);
  if (rec && rec.backend === BACKEND) return rec;
  const err = new Error(`No ${BACKEND} session is thread ${threadId}`);
  err.code = "no-thread-match";
  throw err;
}

/**
 * The full thread id from a full or short one: the bot's codex threads in its log first, then every codex session
 * in the registry. Codes: `no-thread-match`, `thread-id-ambiguous`.
 */
export function resolveThreadId(raw, { bot, readLog = readThreadLog, readRegistry = readSessionRegistry } = {}) {
  const typed = String(raw ?? "").trim();
  if (isThreadId(typed)) return typed.toLowerCase();
  const want = typed.toLowerCase();
  const matches = (id) => typeof id === "string" && want.length >= SHORT_MIN && (id.toLowerCase().startsWith(want) || sessionIdOf(id).toLowerCase().startsWith(want));
  const pick = (ids) => {
    const found = [...new Set(ids.filter((id) => isThreadId(id) && matches(id)))];
    if (found.length > 1) {
      const err = new Error(`Thread id "${typed}" matches ${found.length} threads (${found.join(", ")}): give more characters, or the full id.`);
      err.code = "thread-id-ambiguous";
      throw err;
    }
    return found[0] ?? null;
  };
  const logged = bot ? readLog(bot).filter((r) => recordBackend(r) === BACKEND).map((r) => r.threadId) : [];
  const fromLog = pick(logged);
  if (fromLog) return fromLog;
  const fromRegistry = pick(Object.values(readRegistry().sessions).filter((r) => isRecord(r) && r.backend === BACKEND).map((r) => r.threadId));
  if (fromRegistry) return fromRegistry;
  const err = new Error(`No thread matches "${typed}".`);
  err.code = "no-thread-match";
  throw err;
}
