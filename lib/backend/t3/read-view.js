import { getThreadSnapshot } from "./client.js";
import { helperProjections } from "./helper-requests.js";
import { buildReadView } from "./thread-read.js";

/**
 * The contract's `messages.read`: the thread's snapshot, the delegated helpers waiting on a request (helper-requests.js;
 * one that can't be read leaves the read as it is: the wake about its request still names it), and buildReadView
 * (thread-read.js) of both. `local()`: the read position and sent log, read once the thread is fetched.
 * @returns {Promise<{ view: object, cursor: object | null }>}
 */
export async function readThreadView(token, threadId, { local, ...opts } = {}) {
  const detail = await getThreadSnapshot(token, threadId);
  const projection = detail?.projection ?? detail;
  const helpers = await helperProjections(token, projection).catch(() => []);
  const { cursor, sent } = local?.() ?? {};
  return buildReadView(projection, cursor, { ...opts, sent, helpers });
}
