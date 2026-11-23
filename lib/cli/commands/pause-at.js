import { assertBotMayUseThread } from "../../state/thread-access.js";
import { getThread } from "../../state/thread-store.js";
import { parsePauseAt } from "../../usage/pause/policy.js";
import { botAndThreadIds, threadWorker } from "../helpers.js";
import { effectivePause, ownPause, setThreadPause } from "../thread-pause.js";

/**
 * `pause-at --bot <id> --thread <id> [--percent <1-99> | --off] [--weekly <1-99|off>] [--reset] [--any-thread]`: change
 * a live thread's own low-usage pause thresholds without relaunching it or sending it anything (lib/cli/thread-pause.js):
 * `--percent` / `--off` the 5-hour window's (as `launch --pause-at`), `--weekly` the weekly one's (as
 * `--pause-at-weekly`), `--reset` drops both first (the thread then takes the bot's or the dispatcher's). With none, it
 * shows them. Every value is checked before anything is stored.
 */
export function validateArgs(parsed, cmd = "pause-at") {
  const { values, flags } = parsed;
  const ids = botAndThreadIds(cmd, parsed);
  if (flags.off && values.percent !== undefined) throw new Error("pause-at takes --percent or --off, not both");
  const change = {};
  if (flags.off) change.pauseAt = null;
  else if (values.percent !== undefined) change.pauseAt = parsePauseAt(values.percent, "--percent");
  if (values.weekly !== undefined) change.pauseAtWeekly = parsePauseAt(values.weekly, "--weekly");
  if (flags.reset) change.reset = true;
  return { ...ids, change: Object.keys(change).length ? change : null };
}

export async function run(parsed, cmd) {
  const { bot, thread, change } = validateArgs(parsed, cmd);
  // Resolves the id as typed (its start, or its other form) to the thread's own; nothing is connected or sent.
  const { threadId } = await threadWorker(bot, thread);
  assertBotMayUseThread(bot, threadId, parsed.flags);
  if (!change) {
    const record = getThread(threadId);
    if (!record) throw new Error(`Thread "${threadId}" is not in the thread store, so the watcher doesn't pause it`);
    return { ok: true, threadId, ...ownPause(record), pauseThresholds: effectivePause(record) };
  }
  const { pauseChanged, ...out } = setThreadPause(threadId, change);
  return { ok: true, threadId, ...out, changed: pauseChanged };
}
