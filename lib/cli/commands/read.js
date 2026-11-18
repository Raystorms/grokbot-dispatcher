import { fail } from "../output.js";
import { parseLast } from "../flag-values.js";
import { readReadState, saveReadCursor } from "../../state/read-state-store.js";
import { sentByThread } from "../../state/sent-log.js";
import { HELD_STATES, takeoverState } from "../../state/takeover-store.js";
import { getThread } from "../../state/thread-store.js";
import { pauseView } from "../../usage/pause/policy.js";
import { parseReadRole } from "../../read-role.js";
import { organizeThread } from "../../sessions/thread-actions.js";
import { redactSecrets } from "../../redact.js";
import { threadWorker } from "../helpers.js";
import { failureFields } from "../run-command.js";

/**
 * `read <id> --bot <id> [--last <n> | --all] [--role assistant|user|all | --assistant-only] [--steps] [--settle
 * [--any-thread]]`: what is new since the bot's last read. `--role` narrows the messages (lib/read-role.js).
 * `--settle` then settles the thread in the same call (lib/sessions/thread-actions.js organizeThread, the one `settle`
 * runs, with its ownership check: another bot's thread needs `--any-thread`): its result is `settle`, and a refusal is
 * `settle: { ok: false, error }` next to the read, which still succeeded.
 */
export async function run({ positional, values, flags }) {
  // Reading changes nothing in the backend, so it works on any thread (no ownership check).
  const bot = values.bot;
  if (!bot || !(values.thread ?? positional[1])) fail("read requires a thread id and --bot <id> (read <id> --bot <id>)");
  const { worker, threadId } = await threadWorker(bot, values.thread ?? positional[1]);
  if (values.last !== undefined && flags.all) fail("use only one of --last or --all");
  const last = parseLast(values.last);
  const role = parseReadRole(values, flags);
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
  const held = takeoverState(threadId);
  const pause = pauseView(threadId, { backend: worker.backend });
  const out = {
    ok: true,
    threadId,
    ...view,
    ...(pause ? { pause } : {}),
    // The user has it. Paused by their typing (no wake says so): what they typed, so the bot knows why.
    ...(held && HELD_STATES.has(held.state)
      ? { takeover: { state: held.state, since: held.since ?? held.at, ...(typeof held.message === "string" ? { message: held.message } : {}) } }
      : {}),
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
    return { ok: false, error: redactSecrets(e?.message ?? String(e)), ...failureFields(e), ...(e?.keepOpenCleared ? { keepOpenCleared: true } : {}) };
  }
}
