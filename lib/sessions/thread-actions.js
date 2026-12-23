import { openThreadWorker } from "../backend/index.js";
import { assertBotMayUseThread, isOwnThread } from "../state/thread-access.js";
import { redactedError } from "../redact.js";
import { botDisplayName } from "../state/bots.js";
import { findSession, sessionSummary } from "../state/session-registry.js";
import { clearTakeovers, updateTakeover } from "../state/takeover-store.js";
import { ARCHIVED_NOTE, DELETED_NOTE, getThread, markReopened, markSettledByBot, patchThread, setKeepOpen, settleThreads } from "../state/thread-store.js";
import { botTitle } from "../thread-title.js";

/**
 * What a bot (its commands) and the setup page (its row actions, lib/setup-ui/actions.js) do to one thread: the one
 * code path for each, so a thread settled or taken over from the page is exactly one settled or taken over from the
 * CLI. Each opens the worker of the backend that owns the thread (openThreadWorker), checks the thread is the bot's
 * (assertBotMayUseThread, unless `anyThread`) and returns the command's JSON (without `ok`).
 */

export const ORGANIZE_ACTIONS = Object.freeze(["settle", "unsettle", "archive", "unarchive"]);
const TAKEOVER_ACTIONS = Object.freeze(["takeover", "handback"]);

async function open(bot, thread, anyThread, deps) {
  const { worker, threadId } = await (deps.openThreadWorker ?? openThreadWorker)(thread, { bot });
  assertBotMayUseThread(bot, threadId, { "any-thread": Boolean(anyThread) });
  return { worker, threadId };
}

/**
 * `settle` / `unsettle` / `archive` / `unarchive`: one backend call each (t3: the same payload as T3's UI). The
 * watcher moves the thread between the store's Active and Settled once it sees the change, so settling sends no
 * wake, and when it moves it to Settled it drops the thread's takeover (lib/watcher/lane.js settledWriter). Not
 * here: until the watcher has moved it, a final wake may still be owed for a turn that ended across a restart, and a
 * takeover held till then keeps that wake held as well (lib/watcher/core/finals.js).
 *
 * A thread its backend says is deleted (or no longer exists: error code `thread-gone`) or archived (T3 refuses to
 * settle it: error code `thread-archived`) is done already, so `settle` and `archive` succeed for it, with
 * `alreadyDeleted: true` or `alreadyArchived: true`: the thread store moves it to Settled at once, with a
 * `settledNote` saying so, and its takeover ends (the watcher never moves such a thread itself, and no wake can be
 * owed for it). Nothing is unarchived there. Any other failure stays a failure. So do `unsettle` / `unarchive` of a
 * deleted thread (it can't come back).
 *
 * `unsettle` of an archived thread (T3 won't reactivate one) unarchives it first and then unsettles it, in the one
 * call, when it is the bot's own thread (the thread store says the bot started it): the bot made it, so bringing it
 * back is its call. The output then says `unarchived: true`. Another bot's thread (reached with `anyThread`) still
 * fails with `thread-archived`, saying to `unarchive` it first.
 *
 * `settle` is the word that the thread is done, so it takes the thread's keep-open mark off (keepOpenThread) before
 * the backend settles it, so the watcher never takes this settle for one to undo; the output then says
 * `keepOpenCleared: true`. The mark stays off when the settle fails (it may have landed even so: a reply lost).
 * A settle made on the bot's behalf (`auto`: `merge`, `merge-when-green`) leaves a thread the bot keeps open as it
 * is instead, unsettled and still marked: `{ threadId, action, settled: false, keptOpen: true }`; unless its backend
 * shows it archived or no longer has it (`live`: its summary, when the caller read it already), which the settle then
 * records as done, as for any thread, with the mark kept. A failed settle's error says the mark was taken off
 * (`keepOpenCleared` on it).
 * `byBot`: the bot's own command (`settle`, `read --settle`), not the setup page's: its settle marks the thread settled by
 * the bot (markSettledByBot), so a turn end it had by then gets no final wake (lib/watcher/core/finals.js).
 * @param {{ bot: string, thread: string, action: string, anyThread?: boolean, auto?: boolean, byBot?: boolean }} opts
 */
export async function organizeThread({ bot, thread, action, anyThread = false, auto = false, byBot = false, live }, deps = {}) {
  if (!ORGANIZE_ACTIONS.includes(action)) throw new Error(`The action is one of ${ORGANIZE_ACTIONS.join(", ")}`);
  const { worker, threadId } = await open(bot, thread, anyThread, deps);
  // The cached read first: almost no thread is marked, and taking the mark off holds the store's lock.
  const marked = action === "settle" && getThread(threadId, deps)?.keepOpen === true;
  await worker.connect();
  if (marked && auto && (live !== undefined ? Boolean(live) && !live.archived : await liveAndOpen(worker, threadId))) {
    return { threadId, action, settled: false, keptOpen: true };
  }
  // A settle on the bot's behalf of a thread already done (archived, gone) keeps the mark, for a later reopen.
  const unmarked = marked && !auto && Boolean(setKeepOpen(threadId, false, deps)?.changed);
  const cleared = unmarked ? { keepOpenCleared: true } : {};
  // The bot's own word that the thread is done (not one on its behalf, nor the user's on the setup page): a turn end it
  // had by then gets no final wake. Marked before the settle goes out, so a watcher that sees the settle first finds it;
  // taken off again when the settle fails.
  // Only the thread's own bot: another bot's settle (--any-thread) is no word that the owner has heard its last end.
  // The mark is best effort: a store that can't take it doesn't stop the settle (the final wake then goes out as before).
  const botMark = action === "settle" && byBot && !auto && isOwnThread(bot, threadId, deps);
  const markBefore = botMark ? (getThread(threadId, deps)?.botSettledAt ?? null) : null;
  let botMarked = false;
  if (botMark) {
    try {
      markSettledByBot(threadId, deps);
      botMarked = true;
    } catch {
      /* see above */
    }
  }
  try {
    const result = await worker.organize[action](threadId);
    // Reopened by the bot (or from the setup page), not by the user typing in it: the watcher tracks it again
    // (lib/watcher/core/retire.js). Only once it went through: a failed reopen must leave no mark a later user reopen
    // would count. A pass that sees it unsettled before the mark just leaves it settled until the next one.
    if (action === "unsettle" || action === "unarchive") markReopened(threadId, deps);
    return { threadId, action, ...result, ...cleared };
  } catch (e) {
    // The backend can't name the bot in its archive hint (lib/backend/t3/settle-orphaned.js).
    if (e?.code === "provider-session-gone" && typeof e.message === "string") e.message = e.message.replace("--bot <id>", `--bot ${bot}`);
    if (e?.code === "thread-archived" && action === "unsettle") {
      if (isOwnThread(bot, threadId, deps)) return unarchiveThenUnsettle(worker, threadId, deps);
      e.message = `${e.message} (unarchive it first: grokbot-dispatcher unarchive --bot ${bot} --thread ${threadId}, then unsettle)`;
      throw e;
    }
    const done = ["settle", "archive"].includes(action) ? ALREADY_DONE[e?.code] : null;
    if (!done) {
      // A failed settle takes back only its own mark: one an earlier settle left stays.
      if (botMarked) {
        try {
          markSettledByBot(threadId, deps, markBefore ?? false);
        } catch {
          /* best effort, as above */
        }
      }
      if (unmarked) {
        e.keepOpenCleared = true;
        e.message = `${e.message} (its keep-open mark was taken off: keep-open sets it again)`;
      }
      throw e;
    }
    settleThreads([{ threadId, note: done.note }], deps);
    clearTakeovers([threadId], deps);
    return { threadId, action, settled: true, [done.flag]: true, ...cleared, ...e.scheduleCleanup };
  }
}

/**
 * Rename a thread in its backend, and in the store the title it has then (what search and the lists show). The bot's
 * own threads keep the "<display name> · " prefix; another's gets the title as given.
 */
export async function renameThread({ bot, worker, threadId, title }) {
  // No connect() first: rename refuses an empty title before the session is read.
  const renamed = await worker.organize.rename(threadId, isOwnThread(bot, threadId) && title?.trim() ? botTitle(botDisplayName(bot), title) : title);
  if (typeof renamed?.title === "string") patchThread(threadId, { title: renamed.title });
  return renamed;
}

const SNOOZE_ACTIONS = Object.freeze(["snooze", "unsnooze"]);

/**
 * `snooze` / `unsnooze`: the backend's own snooze (its `snooze` group; t3: T3's `thread.snooze` with no wake time),
 * one call each. Settled threads too: the snooze changes nothing in the thread store, which keeps the thread where it
 * is. The backend's state is the only record of it, so the watcher, `threads` and `read` all see the snooze there: the
 * watcher holds a snoozed thread's wakes (recorded as seen, nothing replayed on unsnooze) and arms no limit resume
 * for it. A `send` from the bot takes the snooze off too (T3 does that for any message sent into the thread). A
 * backend without the group fails with `unsupported-capability`.
 * @param {{ bot: string, thread: string, action: string, anyThread?: boolean }} opts
 */
export async function snoozeThread({ bot, thread, action, anyThread = false }, deps = {}) {
  if (!SNOOZE_ACTIONS.includes(action)) throw new Error(`The action is one of ${SNOOZE_ACTIONS.join(", ")}`);
  const { worker, threadId } = await open(bot, thread, anyThread, deps);
  await worker.connect();
  return { threadId, action, ...(await worker.snooze[action](threadId)) };
}

/**
 * `keep-open --bot <id> --thread <id> [--off]`: put the keep-open mark on one of the bot's own threads, or take it off
 * (`off`). While it is on, the watcher unsettles the thread right after its backend settles it without being asked
 * (T3 settles a thread when its pull request merges), once that settle's final wake is decided, so the thread keeps
 * auto-compacting and sending wakes (lib/watcher/core/keep-open.js). `settle` takes it off. Only the bot's own threads
 * (the thread store says it started them): the mark is the bot's, and nothing overrides that. Marking a thread that is
 * settled already doesn't reopen it (`unsettle` does). The thread store keeps the mark; nothing is sent to the backend.
 * @param {{ bot: string, thread: string, off?: boolean }} opts
 * @returns {{ threadId: string, keepOpen: boolean, changed: boolean }}
 */
export async function keepOpenThread({ bot, thread, off = false }, deps = {}) {
  const { threadId } = await (deps.openThreadWorker ?? openThreadWorker)(thread, { bot });
  if (!isOwnThread(bot, threadId, deps)) throw new Error(`Thread "${threadId}" is not one of this bot's threads: only the bot that started a thread can keep it open`);
  const done = setKeepOpen(threadId, !off, deps);
  if (!done) throw new Error(`Thread "${threadId}" is not in the thread store`);
  return { threadId, keepOpen: !off, changed: done.changed };
}

/**
 * The backend still has the thread and it isn't archived (an `auto` settle leaves such a kept-open thread as it is;
 * one archived or deleted goes through the settle, which records it as done). Unknown (no `threads` group, or the
 * read failed): taken as open.
 */
async function liveAndOpen(worker, threadId) {
  if (!worker.supports?.("threads")) return true;
  try {
    const t = await worker.threads.get(threadId);
    return Boolean(t) && !t.archived;
  } catch {
    return true;
  }
}

/**
 * `unsettle` of the bot's own archived thread: unarchive, then unsettle. The reopen is marked once the unarchive went
 * through (as `unarchive` marks it), so a thread left unarchived but settled by a failed unsettle is still the bot's.
 */
async function unarchiveThenUnsettle(worker, threadId, deps) {
  await worker.organize.unarchive(threadId);
  markReopened(threadId, deps);
  const result = await worker.organize.unsettle(threadId);
  return { threadId, action: "unsettle", unarchived: true, ...result };
}

/** The error codes that mean a thread is done already: what to note on it and the flag the output gets. */
const ALREADY_DONE = Object.freeze({
  "thread-gone": { note: DELETED_NOTE, flag: "alreadyDeleted" },
  "thread-archived": { note: ARCHIVED_NOTE, flag: "alreadyArchived" },
});

/**
 * `takeover` / `handback`. takeover: the user has the thread; notifications stay held (settling still ends tracking).
 * handback: the bot has it again; the watcher resumes from the current state, no replay.
 * The same for a CLI session (lib/state/session-registry.js), whose output adds `session` (which one it is): while
 * the user has it the bot sends nothing into it (assertBotMaySendInto), and handing it back sends nothing.
 * On a backend that keeps a thread open (its `handoff` group: codex), takeover also has it let go of the thread, so
 * the user can continue it in the backend's own app: `release` says whether it was (or will be once the running turn
 * ends) and how to open it there. The takeover stands even when that fails (`release.error`).
 * @param {{ bot: string, thread: string, action: string, anyThread?: boolean }} opts
 */
export async function takeoverThread({ bot, thread, action, anyThread = false }, deps = {}) {
  if (!TAKEOVER_ACTIONS.includes(action)) throw new Error(`The action is one of ${TAKEOVER_ACTIONS.join(", ")}`);
  const { worker, threadId } = await open(bot, thread, anyThread, deps);
  const now = new Date(deps.now ? deps.now() : Date.now()).toISOString();
  const entry = updateTakeover(
    threadId,
    (prev) => (action === "takeover" ? { ...(prev ?? {}), bot, state: "taken-over", since: prev?.since ?? now, at: now } : { bot, state: "handed-back", at: now }),
    deps,
  );
  let release;
  if (action === "takeover" && worker.supports("handoff")) {
    try {
      release = await worker.handoff.release(threadId);
    } catch (e) {
      release = { released: false, error: redactedError(e) };
    }
  }
  const session = findSession(threadId);
  return { threadId, action, takeover: entry, ...(session ? { session: sessionSummary(session) } : {}), ...(release ? { release } : {}) };
}
