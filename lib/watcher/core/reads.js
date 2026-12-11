// The bot's `read`s of its threads, as the read state records them (lib/state/read-state-store.js `readAt`, through
// deps.readAtOf or deps.lastReadAt): what the final wakes, the group and pool holds and the folded ends ask to know
// whether the bot already has an end (resends.js reads the same state for its own check). `read` returns every message
// since the bot's last read, so a thread read at or after an end has that end's turn, and the ones before it.
import { LIMIT_STATUS, PAUSED_STATUS } from "../../wake/statuses.js";
import { TERMINAL_RUN_STATUSES } from "../../wake/run-status.js";
import { wakeTitle } from "../../wake/payload.js";

/**
 * A run end held for a wake group or the bot's wake pool (groups.js) that the bot `read` its thread at or after: told by
 * that read. Carried in the next group or pooled wake as a short entry (`alreadyRead`), or decided with no wake.
 */
export const READ_BY_BOT = "read-by-bot";

/**
 * @param {object} ctx the core's shared context
 */
export function createReads(ctx) {
  const { deps, state, log, isoNow, liveById } = ctx;
  /** bot -> { threadId: when it last ran `read` on it }, as read on this pass (a file read: once per bot per pass) */
  let memo = new Map();

  /** When `bot` last ran `read` on the thread (ISO), else null; unreadable counts as never (the wake goes out). */
  function readAt(bot, threadId) {
    try {
      if (!memo.has(bot)) memo.set(bot, typeof deps.readAtOf === "function" ? (deps.readAtOf(bot) ?? {}) : {});
      const seen = memo.get(bot);
      // Without readAtOf, each thread's is read once per pass too.
      if (typeof deps.readAtOf !== "function" && !Object.hasOwn(seen, threadId)) seen[threadId] = deps.lastReadAt?.(bot, threadId) ?? null;
      return seen[threadId] ?? null;
    } catch {
      return null;
    }
  }

  /** When the bot ran `read` on the thread, when that was at or after the end that came at `at` (it has that turn); else null. */
  function readSince(bot, threadId, at) {
    const read = readAt(bot, threadId);
    return Date.parse(read ?? "") >= Date.parse(at ?? "") ? read : null;
  }

  /** The bot ran `read` on the thread at or after the end that came at `at`: it has that turn. */
  const since = (bot, threadId, at) => readSince(bot, threadId, at) !== null;
  /** A folded end `e` the bot read at or after; not a limit or pause notice: a `read` doesn't show its reset or resume. */
  const foldRead = (bot, threadId, e) =>
    e.status !== LIMIT_STATUS && e.status !== PAUSED_STATUS && e.resetAt === undefined && e.resumeAt === undefined && since(bot, threadId, e.at);

  /**
   * When the bot read the thread, when that was at or after the run end `rec` holds (of any kind); else null. Never
   * for a limit stop (its reset and resume, read as it goes out, are not in a `read`), an end still awaiting the bot
   * (`awaiting`: a plan to approve), one with a folded end the read doesn't cover (a limit or pause notice: foldRead),
   * a question, approval, stall, pause or other wake: what it says may still wait on the bot.
   */
  function heldRead(threadId, rec = state.threads[threadId]) {
    if (!rec?.bot || rec.payload?.awaiting || !TERMINAL_RUN_STATUSES.has(rec.payload?.status ?? rec.status)) return null;
    const at = readSince(rec.bot, threadId, rec.payload?.at);
    return at && ctx.folds.forWake(threadId, rec.key).every((e) => foldRead(rec.bot, threadId, e)) ? at : null;
  }

  /**
   * What a group or pooled wake carries of a held end the bot already read at `at` (heldRead): its thread, title and
   * status, `alreadyRead` and when; no result, no folded ends.
   */
  function entry(threadId, at) {
    const rec = state.threads[threadId];
    return { threadId, title: wakeTitle(liveById.get(threadId)?.title), status: rec?.payload?.status ?? rec?.status ?? "completed", alreadyRead: true, readAt: at };
  }

  /**
   * Record the held end `rec` as told by the bot's read at `at` (heldRead), with the ends folded for the thread that
   * the read covers too, and note it woken as of that read (woken.js), so it never goes out again as a wake of its own.
   * `extra`: `releasedBy`, the thread whose wake listed it.
   */
  function told(threadId, rec, at, extra = {}) {
    ctx.woken.noteWoken(threadId, rec.key, rec.payload?.status ?? rec.status, at, rec.payload);
    ctx.folds.clear(threadId, ctx.folds.forWake(threadId, rec.key).filter((e) => foldRead(rec.bot, threadId, e)), rec.key);
    const { heldAt: _h, ...kept } = rec;
    ctx.delivery.record(threadId, { ...kept, at: isoNow(), outcome: READ_BY_BOT, readAt: at, ...extra });
    log("wake-held-read", { bot: rec.bot, threadId, status: rec.payload?.status ?? rec.status, held: rec.outcome, readAt: at, ...extra });
  }

  /**
   * The ends folded for `threadId`'s wake about `key` (folds.js forWake), but those the bot `read` the thread at or
   * after (foldRead): it has those turns, so they are dropped (told by that read) instead of carried again.
   */
  function foldsFor(bot, threadId, key) {
    const gone = ctx.folds.dropStale(threadId, (e) => foldRead(bot, threadId, e));
    if (gone.length) log("skip-folded-read", { bot, threadId, folded: gone.length });
    return ctx.folds.forWake(threadId, key);
  }

  /** A new pass: read the read state afresh. `bot`: only that bot's (a wake about to carry its held ends). */
  function refresh(bot) {
    if (bot === undefined) memo = new Map();
    else memo.delete(bot);
  }

  return { since, foldRead, heldRead, entry, told, foldsFor, refresh };
}
