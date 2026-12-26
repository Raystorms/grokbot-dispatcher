import { fail } from "../output.js";
import { parseLast } from "../flag-values.js";
import { readReadState, saveReadCursor } from "../../state/read-state-store.js";
import { sentByThread } from "../../state/sent-log.js";
import { takeoverField } from "../../state/takeover-store.js";
import { getThread } from "../../state/thread-store.js";
import { pauseView } from "../../usage/pause/policy.js";
import { parseReadRole } from "../../read-role.js";
import { organizeThread } from "../../sessions/thread-actions.js";
import { redactedError } from "../../redact.js";
import { botAndThreadList, threadWorker } from "../helpers.js";
import { failureFields } from "../failure.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `read <id> --bot <id> [--thread <id>]... [--last <n> | --all] [--role assistant|user|all | --assistant-only]
     [--steps] [--settle [--any-thread]]
     New user/assistant messages since this bot's last read, plus status (T3 includes explicit fast and ultracode settings) and
     anything waiting on an answer (approvals with a risk hint), awaiting
     (plan-ready / asked-you), limit and pause. Works on any thread; changes nothing in T3.
     --role keeps only that side's messages (default all); --last <n> then counts only
     them, so --last 3 --role assistant is the agent's last 3 replies. --assistant-only is
     --role assistant. Messages a role hides count as read (hiddenByRole says how many).
     --settle settles the thread right after the read, in the same call (what settle does,
     same checks: your own thread unless --any-thread). The output has the read plus
     settle: {ok: true, ...} or settle: {ok: false, error} (the read stands either way).
     Several threads in one call: --thread for each (or the ids after the command), with the
     same options: threads (each { ok, threadId, ... }, the JSON it would print alone, or
     { ok: false, threadId, error }), read, failed; exit 1 when one failed.`;

/**
 * `read <id> --bot <id> [--thread <id>]... [--last <n> | --all] [--role assistant|user|all | --assistant-only]
 * [--steps] [--settle [--any-thread]]`: what is new since the bot's last read. `--role` narrows the messages
 * (lib/read-role.js). `--settle` then settles the thread in the same call (lib/sessions/thread-actions.js
 * organizeThread, the one `settle` runs, with its ownership check: another bot's thread needs `--any-thread`): its
 * result is `settle`, and a refusal is `settle: { ok: false, error }` next to the read, which still succeeded.
 * Several threads (a wake that left out more than one thread's message names them all in one `read`): each read in
 * turn with the same options, one failing not stopping the rest, as `threads` (each the JSON it would print alone, or
 * `{ ok: false, threadId, error }`) with `ok` (every one read), `read` and `failed`.
 */
export async function run(parsed) {
  const { values, flags } = parsed;
  // Reading changes nothing in the backend, so it works on any thread (no ownership check).
  if (!values.bot || !(values.thread ?? parsed.lists?.thread ?? parsed.positional[1])) fail("read requires a thread id and --bot <id> (read <id> --bot <id>)");
  const { bot, threads } = botAndThreadList("read", parsed);
  if (values.last !== undefined && flags.all) fail("use only one of --last or --all");
  const opts = { last: parseLast(values.last), role: parseReadRole(values, flags), flags };
  if (threads.length === 1) return readOne(bot, threads[0], opts);
  const results = [];
  for (const raw of threads) {
    try {
      results.push(await readOne(bot, raw, opts));
    } catch (e) {
      results.push({ ok: false, threadId: raw, error: redactedError(e), ...failureFields(e) });
    }
  }
  const failed = results.filter((r) => !r.ok).length;
  return { ok: failed === 0, read: results.length - failed, failed, threads: results };
}

/** One thread's read (and settle), the JSON `read` prints for it. */
async function readOne(bot, raw, { last, role, flags }) {
  const { worker, threadId } = await threadWorker(bot, raw);
  await worker.connect();
  const { view, cursor: next } = await worker.messages.read(threadId, {
    last,
    all: Boolean(flags.all),
    steps: Boolean(flags.steps),
    role,
    // After the thread is fetched, as before: a message sent meanwhile is still the bot's.
    local: () => ({ cursor: readReadState(bot).threads[threadId], sent: sentByThread(threadId) }),
  });
  saveReadCursor(bot, threadId, next);
  const takeover = takeoverField(threadId);
  const pause = pauseView(threadId, { backend: worker.backend });
  const out = {
    ok: true,
    threadId,
    ...view,
    ...(pause ? { pause } : {}),
    // The user has it. Paused by their typing (no wake says so): what they typed, so the bot knows why.
    ...(takeover ? { takeover } : {}),
    // The bot keeps it open after its backend settles it (keep-open).
    ...(getThread(threadId)?.keepOpen === true ? { keepOpen: true } : {}),
  };
  if (flags.settle) {
    out.settle = await settleAfterRead(bot, threadId, flags);
    if (out.settle.keepOpenCleared) delete out.keepOpen;
  }
  return out;
}

/** The settle `read --settle` does once the read is done: `{ ok: true, ...settle's output }`, or `{ ok: false, error, code? }`. */
async function settleAfterRead(bot, threadId, flags) {
  try {
    return { ok: true, ...(await organizeThread({ bot, thread: threadId, action: "settle", anyThread: Boolean(flags["any-thread"]), byBot: true })) };
  } catch (e) {
    return { ok: false, error: redactedError(e), ...failureFields(e), ...(e?.keepOpenCleared ? { keepOpenCleared: true } : {}) };
  }
}
