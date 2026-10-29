import { fail } from "./output.js";
import { openThreadWorker, openWorker } from "../backend/index.js";
import { endWait, seenKeysFromTurn } from "../state/sent-log.js";
import { TERMINAL_RUN_STATUSES } from "../wake/statuses.js";

/** Backstop on a `--wait` mark in the sent log, should the process die without clearing it. */
export const WAIT_MARK_SLACK_MS = 60_000;

/**
 * `--wait` on a thread: the watcher holds the thread's wakes while this runs (`beginWait` must
 * already have been called) and won't wake the bot for what the result shows.
 */
export async function waitAndRecord(worker, threadId, timeoutSec) {
  const bot = worker.bot;
  let turn = null;
  try {
    turn = await worker.turns.wait(threadId, { timeoutSec });
    return turn;
  } finally {
    try {
      endWait(bot, threadId, seenKeysFromTurn(turn, TERMINAL_RUN_STATUSES));
    } catch {
      /* the mark expires on its own */
    }
  }
}

/**
 * Local bookkeeping after T3 already created a thread (launch, fork). If it fails (e.g. a log file
 * that isn't valid JSON), still report the new thread's id, so the bot doesn't launch it again.
 */
export function recordCreatedThread(threadId, what, fn) {
  try {
    fn();
  } catch (e) {
    fail(
      `${what} succeeded (thread ${threadId}), but grokbot-dispatcher could not record it locally, so the watcher won't track it: ${e?.message ?? e}`,
      1,
      { threadId, created: true },
    );
  }
}

/**
 * The worker side for a command that names no thread: the selected backend (lib/backend/, `t3` unless
 * GROKBOT_DISPATCHER_BACKEND names another) bound to the bot's session. Commands reach T3 only through it.
 */
export function workerFor(bot) {
  return openWorker({ bot });
}

/**
 * The worker for a command about one thread: the backend that owns it (its record in the thread store, else
 * the backend that takes the id for its own; see openThreadWorker), and the thread's full id.
 * @returns {Promise<{ worker: object, threadId: string }>}
 */
export function threadWorker(bot, raw) {
  return openThreadWorker(raw, { bot });
}

/** --bot and --thread (or the thread id as the first positional) for thread commands, and the thread's worker. */
export async function botAndThread(cmd, parsed) {
  const bot = parsed.values.bot;
  const raw = parsed.values.thread ?? parsed.positional[1];
  if (!bot || !raw) fail(`${cmd} requires --bot <id> and --thread <id>`);
  const { worker, threadId } = await threadWorker(bot, raw);
  return { bot, worker, threadId };
}
