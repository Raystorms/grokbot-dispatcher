import { fail } from "./output.js";
import { toggleBackendError } from "../backend/errors.js";
import { MAX_THREADS } from "../thread-batch.js";
import { openThreadWorker, openWorker } from "../backend/index.js";
import { endWait, seenKeysFromTurn } from "../state/sent-log.js";
import { assertBotMaySendInto, assertBotMayUseThread, DESPITE_TAKEOVER_FLAG } from "../state/thread-access.js";
import { TERMINAL_RUN_STATUSES } from "../wake/run-status.js";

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
export function workerFor(bot, opts = {}) {
  return openWorker({ bot, ...opts });
}

/**
 * The worker for a command about one thread: the backend that owns it (its record in the thread store, else
 * the backend that takes the id for its own; see openThreadWorker), and the thread's full id.
 * @returns {Promise<{ worker: object, threadId: string }>}
 */
export function threadWorker(bot, raw, opts = {}) {
  return openThreadWorker(raw, { bot, ...opts });
}

/** The flags that let a bot claim another bot's thread (`claim`, `send --claim`). */
export const mayTakeOver = (flags) => Boolean(flags.force || flags["any-thread"]);

/** --bot and --thread (or the thread id as the first positional) for thread commands, as given. */
export function botAndThreadIds(cmd, parsed) {
  const bot = parsed.values.bot;
  const thread = parsed.values.thread ?? parsed.positional[1];
  if (!bot || !thread) fail(`${cmd} requires --bot <id> and --thread <id>`);
  return { bot, thread };
}

/**
 * The thread ids a command that takes several names: `--thread` given several times (lib/cli/parse-args.js collects
 * them), else ids after the command (`settle --bot <id> a b c`), else the one `--thread` (botAndThreadIds). Each id
 * once, in the order given.
 */
export function botAndThreadList(cmd, parsed) {
  // Every id given, however: `--thread a b c` too (the ids after the first are positional), never one of them alone.
  const given = [...(parsed.lists?.thread ?? (parsed.values.thread !== undefined ? [parsed.values.thread] : [])), ...parsed.positional.slice(1)];
  const threads = [...new Set(given.map((t) => String(t).trim()).filter(Boolean))];
  if (!threads.length) {
    const { bot, thread } = botAndThreadIds(cmd, parsed);
    return { bot, threads: [thread] };
  }
  if (!parsed.values.bot) fail(`${cmd} requires --bot <id> and --thread <id>${threads.length > 1 ? " (one or more)" : ""}`);
  if (threads.length > MAX_THREADS) fail(`${cmd} takes at most ${MAX_THREADS} threads; got ${threads.length}`);
  return { bot: parsed.values.bot, threads };
}

/** Send and model preview a T3 selection without dispatching. Refuse before a key or thread can change. */
export function checkThreadModelFlags(backend, flags, command) {
  const error = toggleBackendError(backend, flags);
  if (error) throw error;
  if (flags["dry-run"] && backend !== "t3") fail(`${command} --dry-run requires a T3 thread`);
}

/** --bot and --thread for thread commands (botAndThreadIds), and the thread's worker. */
export async function botAndThread(cmd, parsed, opts) {
  const { bot, thread } = botAndThreadIds(cmd, parsed);
  const { worker, threadId } = await threadWorker(bot, thread, opts);
  return { bot, worker, threadId };
}

/**
 * The guard every command that acts on a thread runs before it does: the bot may use the thread, the user hasn't taken
 * it over (`--despite-takeover` goes ahead anyway), the worker is connected, and the takeover is checked again once it
 * is (the user may have taken the thread over while the command started). Returns the `takeoverGuard` to check once
 * more right before the command's own call goes out.
 */
export async function guardedThread({ bot, worker, threadId, flags, command }) {
  assertBotMayUseThread(bot, threadId, flags);
  const takeoverGuard = { force: Boolean(flags[DESPITE_TAKEOVER_FLAG]), command };
  assertBotMaySendInto(threadId, takeoverGuard);
  await worker.connect();
  assertBotMaySendInto(threadId, takeoverGuard);
  return takeoverGuard;
}
