import { withTimeout } from "./timeouts.js";
import { codedError } from "./coded-error.js";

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

/** The decisions an approval offers when its backend names none (`read` shows them, `approve` takes them); frozen, so spread it for an array to change. */
export const DEFAULT_APPROVAL_DECISIONS = Object.freeze(["accept", "acceptForSession", "decline", "cancel"]);

/** The decisions an approval offers, as the backend said (the well-formed ones), else the usual ones. */
function decisionsOf(r) {
  const offered = Array.isArray(r.decisions) ? r.decisions.filter((d) => typeof d === "string" && /^[A-Za-z][\w-]*$/.test(d)) : [];
  return offered.length ? offered : DEFAULT_APPROVAL_DECISIONS;
}

/** The answer flag for a question request: `--answer` for one question, `--answers` by number for several. */
function answerFlag(request) {
  const n = Number.isInteger(request.questions) && request.questions > 1 ? request.questions : 1;
  if (n === 1) return "--answer <text>";
  return `--answers '{${Array.from({ length: n }, (_, i) => `"${i + 1}": "<text>"`).join(", ")}}'`;
}

/** The command that resolves one open request, as the bot would run it. */
function resolveCommand(request, { bot, threadId, anyThread, despiteTakeover }) {
  const base = `--bot ${bot} --thread ${threadId} --request ${request.requestId}${anyThread ? " --any-thread" : ""}${despiteTakeover ? " --despite-takeover" : ""}`;
  return request.type === "question" ? `answer ${base} ${answerFlag(request)}` : `approve ${base} --decision <${decisionsOf(request).join("|")}>`;
}

/**
 * Decide: the refusal for what the thread waits on (`open`, a `requests.pending` answer), or null when nothing is open.
 * Pure. The error carries `waitingOn` (each request's `type`, `requestId`, a request's `questions` when it holds several,
 * and an approval's `kind` and `decisions`)
 * and `resolveWith` (the command for each, in the same order).
 */
export function awaitingInputError(open, { bot, threadId, anyThread = false, despiteTakeover = false }) {
  const waitingOn = (Array.isArray(open) ? open : [])
    .filter((r) => (r?.type === "question" || r?.type === "approval") && typeof r.requestId === "string" && r.requestId)
    .map((r) =>
      r.type === "question"
        ? { type: "question", requestId: r.requestId, ...(Number.isInteger(r.questions) && r.questions > 1 ? { questions: r.questions } : {}) }
        : { type: "approval", requestId: r.requestId, ...(typeof r.kind === "string" ? { kind: r.kind } : {}), decisions: decisionsOf(r) },
    );
  if (waitingOn.length === 0) return null;
  const questions = waitingOn.filter((r) => r.type === "question").length;
  const approvals = waitingOn.length - questions;
  const what = [questions ? (questions === 1 ? "a question" : `${questions} questions`) : null, approvals ? (approvals === 1 ? "an approval" : `${approvals} approvals`) : null]
    .filter(Boolean)
    .join(" and ");
  const how = [questions ? "answer" : null, approvals ? "approve" : null].filter(Boolean).join(" / ");
  const resolveWith = waitingOn.map((r) => resolveCommand(r, { bot, threadId, anyThread, despiteTakeover }));
  // The request ids stay out of the text (T3's run to ~300 characters): they are in waitingOn and resolveWith.
  return codedError(
    `Thread ${threadId} is waiting on ${what}: send doesn't resolve it (the message would be steered into the turn and the request would stay open). Resolve it with ${how}: the command is in resolveWith.`,
    AWAITING_INPUT,
    { hint: `Run the ${how} command it names, then send again. If it says the request was answered already, just send again; --${DESPITE_REQUEST_FLAG} only when the same refusal repeats, or to steer a message in while the request stays open.`, details: { waitingOn, resolveWith } },
  );
}

/**
 * Refuses (throws `awaiting-input`) when the thread has an open question or approval; otherwise returns nothing. A
 * backend without `requests`, or a read that fails or takes longer than the timeout, lets the send go on; credentials
 * the backend refuses fail it (`auth-required`, `auth-renew-failed`), as the send itself would.
 */
export async function assertNoOpenRequest(worker, { bot, threadId, anyThread = false, despiteTakeover = false }, deps = {}) {
  if (!worker?.supports?.("requests")) return;
  // The session first, untimed (the send needs it anyway, and its error is the send's): only the read is cut off.
  await worker.connect?.();
  const timeoutMs = deps.timeoutMs ?? REQUEST_READ_TIMEOUT_MS;
  let open;
  try {
    open = await withTimeout(Promise.resolve().then(() => worker.requests.pending(threadId, { timeoutMs })), timeoutMs);
  } catch (e) {
    // Credentials refused (and not renewed): the send would fail the same way, so it fails here.
    if (e?.code === "auth-required" || e?.code === "auth-renew-failed") throw e;
    return;
  }
  const err = awaitingInputError(open, { bot, threadId, anyThread, despiteTakeover });
  if (err) throw err;
}
