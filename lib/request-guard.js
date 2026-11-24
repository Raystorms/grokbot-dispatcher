import { withTimeout } from "./timeouts.js";

/**
 * `send`'s open-request check. A follow-up into a thread that waits on a question or an approval doesn't answer it: T3
 * steers the message into the turn (`landed: "steered"`) and the request stays open, so the thread stays stuck. So
 * `send` refuses such a thread (code "awaiting-input") before anything is set or sent, and names the command that
 * resolves what is open: `answer` for a question, `approve` for an approval. `send --despite-request` sends anyway.
 *
 * What the thread waits on is the backend's `requests.pending` (lib/backend/index.js): one read, cut off after
 * REQUEST_READ_TIMEOUT_MS. A backend without the group (claude), or a read that fails or is slow, lets the send go on
 * as before: the check never blocks a send on what it can't read.
 */

export const AWAITING_INPUT = "awaiting-input";
export const DESPITE_REQUEST_FLAG = "despite-request";
/** How long the check waits for the backend's reading before it lets the send go on unchecked. */
export const REQUEST_READ_TIMEOUT_MS = 5000;

const APPROVAL_DECISIONS = ["accept", "acceptForSession", "decline", "cancel"];

/** The decisions an approval offers, as the backend said, else the usual ones. */
const decisionsOf = (r) => (Array.isArray(r.decisions) && r.decisions.length && r.decisions.every((d) => typeof d === "string" && /^[A-Za-z]+$/.test(d)) ? r.decisions : APPROVAL_DECISIONS);

/** The command that resolves one open request, as the bot would run it. */
function resolveCommand(request, { bot, threadId, anyThread }) {
  const base = `--bot ${bot} --thread ${threadId} --request ${request.requestId}${anyThread ? " --any-thread" : ""}`;
  return request.type === "question" ? `answer ${base} --answer <text>` : `approve ${base} --decision <${decisionsOf(request).join("|")}>`;
}

/**
 * Decide: the refusal for what the thread waits on (`open`, a `requests.pending` answer), or null when nothing is open.
 * Pure. The error carries `waitingOn` (each request's `type`, `requestId`, and an approval's `kind` and `decisions`)
 * and `resolveWith` (the command for each, in the same order).
 */
export function awaitingInputError(open, { bot, threadId, anyThread = false }) {
  const waitingOn = (Array.isArray(open) ? open : [])
    .filter((r) => (r?.type === "question" || r?.type === "approval") && typeof r.requestId === "string" && r.requestId)
    .map((r) => ({ type: r.type, requestId: r.requestId, ...(r.type === "approval" ? { ...(typeof r.kind === "string" ? { kind: r.kind } : {}), decisions: decisionsOf(r) } : {}) }));
  if (waitingOn.length === 0) return null;
  const questions = waitingOn.filter((r) => r.type === "question").length;
  const approvals = waitingOn.length - questions;
  const what = [questions ? (questions === 1 ? "a question" : `${questions} questions`) : null, approvals ? (approvals === 1 ? "an approval" : `${approvals} approvals`) : null]
    .filter(Boolean)
    .join(" and ");
  const how = [questions ? "answer" : null, approvals ? "approve" : null].filter(Boolean).join(" / ");
  const resolveWith = waitingOn.map((r) => resolveCommand(r, { bot, threadId, anyThread }));
  const err = new Error(
    `Thread ${threadId} is waiting on ${what}: send doesn't resolve it (the message would be steered into the turn and the request would stay open). Resolve it with ${how}: ${resolveWith.join("; ")}`,
  );
  err.code = AWAITING_INPUT;
  err.hint = `Run the ${how} command it names. If it says the request was answered already, send again with --${DESPITE_REQUEST_FLAG}; otherwise --${DESPITE_REQUEST_FLAG} only to steer a message into the turn while the request stays open.`;
  err.details = { waitingOn, resolveWith };
  return err;
}

/**
 * Refuses (throws `awaiting-input`) when the thread has an open question or approval; otherwise returns nothing. A
 * backend without `requests`, or a read that fails or takes longer than the timeout, lets the send go on.
 */
export async function assertNoOpenRequest(worker, { bot, threadId, anyThread = false }, deps = {}) {
  if (!worker?.supports?.("requests")) return;
  const timeoutMs = deps.timeoutMs ?? REQUEST_READ_TIMEOUT_MS;
  let open;
  try {
    open = await withTimeout(Promise.resolve().then(() => worker.requests.pending(threadId, { timeoutMs })), timeoutMs);
  } catch {
    return;
  }
  const err = awaitingInputError(open, { bot, threadId, anyThread });
  if (err) throw err;
}
