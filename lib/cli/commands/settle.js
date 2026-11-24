import { organizeThread } from "../../sessions/thread-actions.js";
import { redactedError } from "../../redact.js";
import { botAndThreadIds } from "../helpers.js";
import { fail } from "../output.js";
import { failureFields } from "../failure.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `settle | unsettle --bot <id> --thread <id> [--thread <id>]... [--any-thread]
     Several threads in one call: --thread for each (or the ids after the command); each is
     done in turn, one failing not stopping the rest: results (each { thread, ok, ... }),
     done, failed; exit 1 when one failed. archive and unarchive take several too.
     settle: done (the watcher stops tracking it; a turn whose end never reached you still
     gets its final wake; a takeover of it ends).
     unsettle: back to Active (the setup page's Settle and Reactivate run the same).
     On codex, settle also archives the thread in the ChatGPT app; unsettle unarchives it.
     unsettle of your own archived thread unarchives it first (unarchived: true).
     On claude, the watcher also turns a settled session's Remote Control off once it is idle.
     On T3, an approval whose agent (provider session) is gone is cleared first: its run is
     interrupted, then the thread settles (clearedRequests). If T3 won't, code
     provider-session-gone: archive the thread instead.
archive | unarchive --bot <id> --thread <id> [--any-thread]   (not on codex: settle archives)`;

/** At most this many threads in one call. */
export const MAX_THREADS = 50;

/**
 * The thread ids a `settle` / `unsettle` / `archive` / `unarchive` names: `--thread` given several times
 * (lib/cli/parse-args.js collects them), else ids after the command (`settle --bot <id> a b c`), else the one
 * `--thread` (botAndThreadIds). Each id once, in the order given.
 */
export function validateArgs(parsed, cmd) {
  // Every id given, however: `--thread a b c` too (the ids after the first are positional), never one of them alone.
  const given = [...(parsed.lists?.thread ?? (parsed.values.thread !== undefined ? [parsed.values.thread] : [])), ...parsed.positional.slice(1)];
  const unique = [...new Set(given.map((t) => String(t).trim()).filter(Boolean))];
  // One thread, however often given: the one-thread output.
  const listed = unique.length > 1 ? unique : null;
  if (!listed && unique.length === 1) {
    if (!parsed.values.bot) fail(`${cmd} requires --bot <id> and --thread <id>`);
    return { bot: parsed.values.bot, threads: unique };
  }
  if (!listed) {
    const { bot, thread } = botAndThreadIds(cmd, parsed);
    return { bot, threads: [thread] };
  }
  const bot = parsed.values.bot;
  const threads = [...new Set(listed.map((t) => String(t).trim()).filter(Boolean))];
  if (!bot || !threads.length) fail(`${cmd} requires --bot <id> and --thread <id> (one or more)`);
  if (threads.length > MAX_THREADS) fail(`${cmd} takes at most ${MAX_THREADS} threads; got ${threads.length}`);
  return { bot, threads };
}

/**
 * `settle` / `unsettle` / `archive` / `unarchive --bot <id> --thread <id> [--thread <id>]... [--any-thread]`
 * (lib/sessions/thread-actions.js organizeThread, which the setup page's Settle and Reactivate run too). One thread:
 * its result, as always. Several: each one in turn, one failing not stopping the rest, as `results` (each
 * `{ thread, ok, ... }`, the JSON it would print alone) with `ok` (every one succeeded), `done` and `failed`.
 */
export async function run(parsed, cmd) {
  const { bot, threads } = validateArgs(parsed, cmd);
  const anyThread = Boolean(parsed.flags["any-thread"]);
  const one = (thread) => organizeThread({ bot, thread, action: cmd, anyThread, byBot: true });
  if (threads.length === 1) return { ok: true, ...(await one(threads[0])) };
  const results = [];
  for (const thread of threads) {
    try {
      results.push({ thread, ok: true, ...(await one(thread)) });
    } catch (e) {
      results.push({ thread, ok: false, error: redactedError(e), ...failureFields(e) });
    }
  }
  const failed = results.filter((r) => !r.ok).length;
  return { ok: failed === 0, action: cmd, done: results.length - failed, failed, results };
}
