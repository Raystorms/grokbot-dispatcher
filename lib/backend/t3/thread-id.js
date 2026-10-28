import { readThreadLog } from "../../state/thread-log.js";

/** Shortest id prefix accepted (`f00dcafe` is 8). */
export const SHORT_ID_MIN = 4;

/** The thread's own id: the part after the last `:` (`thread:project:<project>:<uuid>` -> `<uuid>`). */
const tailOf = (id) => String(id).slice(String(id).lastIndexOf(":") + 1).toLowerCase();

/** A full T3 thread id (`thread:…`), as opposed to a short one. */
export const isFullThreadId = (raw) => String(raw).includes(":");

/** All of T3's threads in a shell snapshot, archived included. */
const allShellThreads = (shell) => [...(shell?.threads ?? []), ...(shell?.archivedThreads ?? [])];

/** The shell's thread with this full id, archived ones included; null when none. */
export const findShellThread = (shell, id) => allShellThreads(shell).find((t) => t?.id === id) ?? null;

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
 * a short one (`f00dcafe`, the start of the thread's own id) looked up in the bot's registry first,
 * then among T3's threads (archived included). Fails when nothing or more than one thread matches.
 * @param {string} raw
 * @param {{ botName?: string, fetchShell?: () => Promise<{ threads?: { id: string }[], archivedThreads?: { id: string }[] }>, readLog?: (botName: string) => { threadId: string }[] }} [opts]
 */
export async function resolveThreadId(raw, { botName, fetchShell, readLog = readThreadLog } = {}) {
  const typed = String(raw ?? "").trim();
  if (!typed || isFullThreadId(typed)) return typed;
  if (typed.length < SHORT_ID_MIN) throw new Error(`Thread id "${typed}" is too short: give at least ${SHORT_ID_MIN} characters, or the full id.`);
  const pick = (found) => {
    if (found.length > 1) throw new Error(`Thread id "${typed}" matches ${found.length} threads (${found.join(", ")}): give more characters, or the full id.`);
    return found[0] ?? null;
  };
  const own = botName ? pick(matchShortThreadId(typed, readLog(botName).map((r) => r?.threadId))) : null;
  if (own) return own;
  if (typeof fetchShell === "function") {
    const shell = await fetchShell();
    const ids = allShellThreads(shell).map((t) => t?.id);
    const found = pick(matchShortThreadId(typed, ids));
    if (found) return found;
  }
  throw new Error(`No thread matches "${typed}".`);
}
