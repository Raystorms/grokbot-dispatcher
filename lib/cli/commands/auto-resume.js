import { assertBotMayUseThread } from "../../state/thread-access.js";
import { setAutoResumeOptOut } from "../../state/auto-resume-store.js";
import { ARMED, pauseView } from "../../usage/pause/policy.js";
import { botAndThread, botAndThreadIds } from "../helpers.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `auto-resume --bot <id> --thread <id> [--off] [--any-thread]
     On by default: a thread stopped by a usage limit is resumed by T3 when the limit
     resets (the watcher arms it). --off opts the thread out, for later limit stops too;
     without --off it is back in (and armed now if it is stopped).`;

export function validateArgs(parsed, cmd) {
  return botAndThreadIds(cmd, parsed);
}

/**
 * `auto-resume --bot <id> --thread <id> [--off] [--any-thread]`. On by default: the watcher has T3
 * resume a bot's thread stopped by a usage limit once the limit resets (T3's own limit recovery).
 * `--off` opts the thread out, for every later limit stop too; without it, the thread is back in,
 * and armed now if it is stopped.
 */
export async function run(parsed, cmd) {
  const { bot, worker, threadId } = await botAndThread(cmd, parsed);
  assertBotMayUseThread(bot, threadId, parsed.flags);
  const off = Boolean(parsed.flags.off);
  // Kept before T3 is told: a watcher arming the thread meanwhile reads it once its arm lands, and undoes it.
  setAutoResumeOptOut(threadId, off, { bot });
  const pause = pauseView(threadId, { backend: worker.backend });
  if (pause && pause.phase !== ARMED && !off) {
    // Paused for low usage: the watcher resumes it, nothing to arm. (An armed pause resumes nothing: it falls through.)
    return { ok: true, threadId, autoResume: true, by: "watcher", optOut: false, pause };
  }
  await worker.connect();
  let result;
  try {
    result = await worker.limits.autoResume(threadId, { off });
  } catch (e) {
    // Not stopped by a limit now (or, opting out, nothing T3 could have armed): only the choice changed.
    if (e?.code !== "not-limited" && !(off && e?.code === "no-reset-time")) throw e;
    return { ok: true, threadId, autoResume: !off, optOut: off, limited: e.code !== "not-limited" };
  }
  return { ok: true, threadId, by: "t3", optOut: off, ...result };
}
