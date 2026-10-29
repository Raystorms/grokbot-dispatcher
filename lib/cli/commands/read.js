import { fail } from "../output.js";
import { parseLast } from "../flag-values.js";
import { readReadState, saveReadCursor } from "../../state/read-state-store.js";
import { sentByThread } from "../../state/sent-log.js";
import { HELD_STATES, takeoverState } from "../../state/takeover-store.js";
import { pauseView } from "../../usage/pause/policy.js";
import { threadWorker } from "../helpers.js";

/** `read <id> --bot <name> [--last <n> | --all] [--steps]`: what is new since the bot's last read. */
export async function run({ positional, values, flags }) {
  // Reading changes nothing in the backend, so it works on any thread (no ownership check).
  const bot = values.bot;
  if (!bot || !(values.thread ?? positional[1])) fail("read requires a thread id and --bot <name> (read <id> --bot <name>)");
  const { worker, threadId } = await threadWorker(bot, values.thread ?? positional[1]);
  if (values.last !== undefined && flags.all) fail("use only one of --last or --all");
  const last = parseLast(values.last);
  await worker.connect();
  const { view, cursor: next } = await worker.messages.read(threadId, {
    last,
    all: Boolean(flags.all),
    steps: Boolean(flags.steps),
    // After the thread is fetched, as before: a message sent meanwhile is still the bot's.
    local: () => ({ cursor: readReadState(bot).threads[threadId], sent: sentByThread(threadId) }),
  });
  saveReadCursor(bot, threadId, next);
  const held = takeoverState(threadId);
  const pause = pauseView(threadId, { backend: worker.backend });
  return {
    ok: true,
    threadId,
    ...view,
    ...(pause ? { pause } : {}),
    ...(held && HELD_STATES.has(held.state) ? { takeover: { state: held.state, since: held.since ?? held.at } } : {}),
  };
}
