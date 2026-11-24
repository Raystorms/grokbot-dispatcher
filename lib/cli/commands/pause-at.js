import { assertBotMayUseThread } from "../../state/thread-access.js";
import { getThread } from "../../state/thread-store.js";
import { parsePauseAt } from "../../usage/pause/policy.js";
import { botAndThreadIds, threadWorker } from "../helpers.js";
import { effectivePause, NO_PAUSE, ownPause, setThreadPause } from "../thread-pause.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `pause-at --bot <id> --thread <id> [--percent <1-99> | --off] [--weekly <1-99|off>]
         [--reset] [--no-pause] [--any-thread]
     Changes a live thread's own low-usage pause thresholds without relaunching it or
     sending it anything: --percent / --off the 5-hour window's (as launch --pause-at),
     --weekly the weekly one's (as --pause-at-weekly); --reset drops both first, so the
     bot's or the dispatcher's apply; --no-pause (alone) turns both off. Checked like
     launch's (above 50 only as <n>left).
     The watcher uses them on its next look, a paused thread's included. With none,
     shows them; pauseThresholds is what is in effect and where each comes from.`;

/**
 * `pause-at --bot <id> --thread <id> [--percent <1-99> | --off] [--weekly <1-99|off>] [--reset] | --no-pause
 * [--any-thread]`: change a live thread's own low-usage pause thresholds without relaunching it or sending it anything
 * (lib/cli/thread-pause.js): `--percent` / `--off` the 5-hour window's (as `launch --pause-at`), `--weekly` the weekly
 * one's (as `--pause-at-weekly`), `--reset` drops both first (the thread then takes the bot's or the dispatcher's),
 * `--no-pause` turns both off (alone). With none, it shows them. Every value is checked before anything is stored.
 */
export function validateArgs(parsed, cmd = "pause-at") {
  const { values, flags } = parsed;
  const ids = botAndThreadIds(cmd, parsed);
  if (flags["no-pause"]) {
    const others = [
      ["--percent", values.percent !== undefined],
      ["--off", Boolean(flags.off)],
      ["--weekly", values.weekly !== undefined],
      ["--reset", Boolean(flags.reset)],
    ].filter(([, given]) => given);
    if (others.length) throw new Error(`pause-at --no-pause turns off both thresholds: leave out ${others.map(([name]) => name).join(" and ")}`);
    return { ...ids, change: { ...NO_PAUSE } };
  }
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
