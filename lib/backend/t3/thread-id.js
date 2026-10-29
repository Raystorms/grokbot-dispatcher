import { botThreads } from "../../state/thread-store.js";
import { allShellThreads, findShellThread } from "../../shell-thread.js";

export { findShellThread };

/** Shortest id prefix accepted (`f00dcafe` is 8). */
export const SHORT_ID_MIN = 4;

/** The thread's own id: the part after the last `:` (`thread:project:<project>:<uuid>` -> `<uuid>`). */
const tailOf = (id) => String(id).slice(String(id).lastIndexOf(":") + 1).toLowerCase();

/** A full T3 thread id (`thread:…`), as opposed to a short one. */
export const isFullThreadId = (raw) => String(raw).includes(":");

/**
 * Full thread ids among `ids` that a short id names: the thread's own id or a prefix of it, any case.
 * @param {string} raw
 * @param {string[]} ids
 */
export function matchShortThreadId(raw, ids) {
  const want = String(raw).trim().toLowerCase();
  return [...new Set(ids.filter((id) => typeof id === "string" && tailOf(id).startsWith(want)))];
}

/**
 * The full thread id for what was typed after --thread (or as the id positional): a full id as is;
 * a short one (`f00dcafe`, the start of the thread's own id) looked up among the bot's threads in the thread store first,
 * then among T3's threads (archived included). Fails when nothing (code "no-thread-match") or more than
 * one thread (code "thread-id-ambiguous") matches.
 * @param {string} raw
 * @param {{ botId?: string, fetchShell?: () => Promise<{ threads?: { id: string }[], archivedThreads?: { id: string }[] }>, readLog?: (botId: string) => { threadId: string }[] }} [opts]
 */
export async function resolveThreadId(raw, { botId, fetchShell, readLog = botThreads } = {}) {
  const typed = String(raw ?? "").trim();
  if (!typed || isFullThreadId(typed)) return typed;
  if (typed.length < SHORT_ID_MIN) throw new Error(`Thread id "${typed}" is too short: give at least ${SHORT_ID_MIN} characters, or the full id.`);
  const pick = (found) => {
    if (found.length > 1) {
      const err = new Error(`Thread id "${typed}" matches ${found.length} threads (${found.join(", ")}): give more characters, or the full id.`);
      err.code = "thread-id-ambiguous";
      throw err;
    }
    return found[0] ?? null;
  };
  const own = botId ? pick(matchShortThreadId(typed, readLog(botId).map((r) => r?.threadId))) : null;
  if (own) return own;
  if (typeof fetchShell === "function") {
    const shell = await fetchShell();
    const ids = allShellThreads(shell).map((t) => t?.id);
    const found = pick(matchShortThreadId(typed, ids));
    if (found) return found;
  }
  const err = new Error(`No thread matches "${typed}".`);
  err.code = "no-thread-match";
  throw err;
}
