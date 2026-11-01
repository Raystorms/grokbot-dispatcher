import { openThreadWorker } from "../backend/index.js";
import { assertBotMayUseThread } from "../state/thread-access.js";
import { redactSecrets } from "../redact.js";
import { findSession, sessionSummary } from "../state/session-registry.js";
import { clearTakeovers, updateTakeover } from "../state/takeover-store.js";
import { DELETED_NOTE, settleThreads } from "../state/thread-store.js";

/**
 * What a bot (its commands) and the setup page (its row actions, lib/setup-ui/actions.js) do to one thread: the one
 * code path for each, so a thread settled or taken over from the page is exactly one settled or taken over from the
 * CLI. Each opens the worker of the backend that owns the thread (openThreadWorker), checks the thread is the bot's
 * (assertBotMayUseThread, unless `anyThread`) and returns the command's JSON (without `ok`).
 */

export const ORGANIZE_ACTIONS = Object.freeze(["settle", "unsettle", "archive", "unarchive"]);
export const TAKEOVER_ACTIONS = Object.freeze(["takeover", "handback"]);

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
 * A thread its backend says is deleted (or no longer exists: error code `thread-gone`) is done already, so `settle`
 * and `archive` succeed for it, with `alreadyDeleted: true`: the thread store moves it to Settled at once, with a
 * `settledNote` saying so, and its takeover ends (the watcher never moves a deleted thread itself, and no wake can be
 * owed for it). Any other failure stays a failure, and so does `unsettle` / `unarchive` of a deleted thread.
 * @param {{ bot: string, thread: string, action: string, anyThread?: boolean }} opts
 */
export async function organizeThread({ bot, thread, action, anyThread = false }, deps = {}) {
  if (!ORGANIZE_ACTIONS.includes(action)) throw new Error(`The action is one of ${ORGANIZE_ACTIONS.join(", ")}`);
  const { worker, threadId } = await open(bot, thread, anyThread, deps);
  await worker.connect();
  try {
    const result = await worker.organize[action](threadId);
    return { threadId, action, ...result };
  } catch (e) {
    if (e?.code !== "thread-gone" || !["settle", "archive"].includes(action)) throw e;
    settleThreads([{ threadId, note: DELETED_NOTE }], deps);
    clearTakeovers([threadId], deps);
    return { threadId, action, settled: true, alreadyDeleted: true };
  }
}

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
      release = { released: false, error: redactSecrets(e?.message ?? String(e)) };
    }
  }
  const session = findSession(threadId);
  return { threadId, action, takeover: entry, ...(session ? { session: sessionSummary(session) } : {}), ...(release ? { release } : {}) };
}
