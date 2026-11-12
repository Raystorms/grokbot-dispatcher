import { botThreads, listThreads } from "../../state/thread-store.js";
import { allShellThreads, findShellThread } from "../../shell-thread.js";
import { recordBackend } from "../default.js";
import { ownThreadId, parseProjectThreadId, sameThreadIds } from "../../thread-id-forms.js";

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
 * The full thread id for what was typed after --thread (or as the id positional): a full id as is, except a project
 * one (`thread:project:<project>:<uuid>`) that names a thread known under its bare form (see lib/thread-id-forms.js:
 * T3 holds a thread under one form only), which gives that id, and a bare id whose thread is known as a project id,
 * which gives that. Known: in the thread store first (the bot's threads, then any bot's), then in T3's threads
 * (archived included; asked only for a project id the store doesn't have). A short one (`f00dcafe`, the start of
 * the thread's own id) is looked up the same way. Fails when nothing (code "no-thread-match") or more than one thread
 * (code "thread-id-ambiguous") matches a short id; a full id nothing knows is returned as typed, for T3 to answer.
 * @param {string} raw
 * @param {{ botId?: string, fetchShell?: () => Promise<{ threads?: { id: string }[], archivedThreads?: { id: string }[] }>, readLog?: (botId: string) => { threadId: string }[], readStore?: (own: string) => { threadId: string }[] }} [opts]
 *   `readStore`: the records of every bot that hold a thread's own id (default: the thread store's T3 records)
 */
export async function resolveThreadId(raw, { botId, fetchShell, readLog = botThreads, readStore = storedByOwnId } = {}) {
  const typed = String(raw ?? "").trim();
  if (!typed) return typed;
  const pick = (found) => {
    if (found.length > 1) {
      const err = new Error(`Thread id "${typed}" matches ${found.length} threads (${found.join(", ")}): give more characters, or the full id.`);
      err.code = "thread-id-ambiguous";
      throw err;
    }
    return found[0] ?? null;
  };
  const project = parseProjectThreadId(typed);
  if (isFullThreadId(typed)) {
    if (!project) return typed;
    const stored = [...(botId ? readLog(botId) : []), ...readStore(project.own)].map((r) => r?.threadId);
    const known = pick(sameThreadIds(typed, stored));
    if (known) return known;
    if (typeof fetchShell === "function") {
      try {
        const found = pick(sameThreadIds(typed, allShellThreads(await fetchShell()).map((t) => t?.id)));
        if (found) return found;
      } catch (e) {
        // T3 can't say: the command goes on with the id as typed and fails (or not) there, as it did before this lookup.
        if (e?.code === "thread-id-ambiguous") throw e;
      }
    }
    return typed;
  }
  if (typed.length < SHORT_ID_MIN) throw new Error(`Thread id "${typed}" is too short: give at least ${SHORT_ID_MIN} characters, or the full id.`);
  // A whole id (the bare form of a project one) names its thread, even when a longer id starts the same.
  const lookup = (ids) => {
    const found = matchShortThreadId(typed, ids);
    const whole = found.find((id) => id.toLowerCase() === typed.toLowerCase());
    return pick(whole ? [whole] : found);
  };
  const own = botId ? lookup(readLog(botId).map((r) => r?.threadId)) : null;
  if (own) return own;
  if (typeof fetchShell === "function") {
    const shell = await fetchShell();
    const found = lookup(allShellThreads(shell).map((t) => t?.id));
    if (found) return found;
  }
  const err = new Error(`No thread matches "${typed}".`);
  err.code = "no-thread-match";
  throw err;
}

/** The thread store's T3 records (any bot's) whose id holds `own`: a thread's records under both of its id forms. */
function storedByOwnId(own) {
  return listThreads({ idPrefix: own }).filter((r) => ownThreadId(r.threadId) === own.toLowerCase() && recordBackend(r) === "t3");
}
