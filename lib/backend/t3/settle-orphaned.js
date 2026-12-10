import { buildRunInterruptCommand, dispatchOrchestrationCommand, getThreadProjectionOverWs } from "./thread-control.js";
import { buildSettleCommand, dispatchSimple, pendingRuntimeRequests } from "./thread-manage.js";
import { redactedError } from "../../redact.js";
import { codedError } from "../../coded-error.js";

/**
 * `settle` on T3, past an approval whose provider session is gone. T3 refuses `thread.settle` while a request waits
 * ("is waiting on an approval or question"), and a live request whose provider session T3 no longer has can't be
 * answered either: every `runtime-request.respond` fails with "Provider session <id> was not found". Such a request is
 * orphaned: the projection lists no provider session with its id (the same lookup T3's respond makes), or T3 marked
 * it not resumable while it still shows as pending.
 *
 * When every request that blocks the settle is orphaned, its run is interrupted (`run.interrupt`): with the run's
 * provider session gone, T3 ends the run itself and cancels its pending requests, and the settle is sent again
 * (`clearedRequests` lists them). A blocking request with a live session is left alone, and the settle fails as T3
 * said (answer it with `approve` / `answer`). When the orphan can't be cleared (T3 refuses the interrupt, or the
 * settle is still refused after it), the error has code `provider-session-gone` and points at `archive`, which T3
 * takes with a request pending.
 */

const SETTLE_BLOCKED_RE = /waiting on an approval or question/i;

/** The pending requests that stop T3 settling the thread (a question answered by a plain message does not). */
export function blockingRequests(projection) {
  return pendingRuntimeRequests(projection).filter((r) => r.kind !== "user_input" || r.responseCapability?.type !== "message");
}

/** The pending requests no one can answer: their provider session is gone, or T3 says they can't be resumed. */
export function orphanedRequests(projection) {
  const sessions = new Set((projection?.providerSessions ?? []).map((s) => s.id));
  return pendingRuntimeRequests(projection).filter((r) => {
    const cap = r.responseCapability;
    if (cap?.type === "not_resumable") return true;
    return cap?.type === "live" && Boolean(cap.providerSessionId) && !sessions.has(cap.providerSessionId);
  });
}

/**
 * The run a request belongs to: its node's run, else its provider turn's; null when neither says. Never guessed from
 * the thread's active run: that may be a healthy later run, which interrupting would stop.
 */
export function runOfRequest(projection, request) {
  const node = (projection?.nodes ?? []).find((n) => n.id === request.nodeId);
  if (node?.runId) return node.runId;
  const turn = request.providerTurnId ? (projection?.providerTurns ?? []).find((t) => t.id === request.providerTurnId) : null;
  const attempt = turn ? (projection?.attempts ?? []).find((a) => a.id === turn.runAttemptId) : null;
  return attempt?.runId ?? null;
}

function providerSessionGone(threadId, requests, cause) {
  const ids = requests.map((r) => r.id).join(", ");
  return codedError(
    `Thread ${threadId} can't be settled: it is waiting on ${requests.length === 1 ? "a request" : "requests"} (${ids}) whose provider session is gone, so no answer reaches it${cause ? ` (${cause})` : ""}. Archive it instead: grokbot-dispatcher archive --bot <id> --thread ${threadId}`,
    "provider-session-gone",
    { requestIds: requests.map((r) => r.id) },
  );
}

/**
 * Read-only check for `next --dry-run`: verifies whether `threadId` has a live blocking approval/question
 * or an uninterruptible orphaned request that would stop `thread.settle`.
 */
export function checkSettleBlockers(projection, threadId) {
  const blocking = blockingRequests(projection);
  if (!blocking.length) return { ok: true, dryRun: true };
  const orphaned = new Set(orphanedRequests(projection).map((r) => r.id));
  const live = blocking.filter((r) => !orphaned.has(r.id));
  if (live.length) {
    const ids = live.map((r) => r.id).join(", ");
    const kinds = [...new Set(live.map((r) => (r.kind === "user_input" ? "a question" : "an approval")))].join(" and ");
    throw new Error(`Thread ${threadId} can't be settled yet: it is waiting on ${kinds} (${ids}). Answer or approve it first.`);
  }
  const runs = blocking.map((r) => runOfRequest(projection, r));
  if (runs.some((r) => !r)) throw providerSessionGone(threadId, blocking, "its run could not be identified");
  return { ok: true, dryRun: true, wouldClearRequests: blocking.map((r) => r.id) };
}

/**
 * Settle the thread (`thread.settle`), clearing an orphaned request first if that is all that stops it.
 * With `dryRun: true`, reads the thread projection and checks for blocking requests without mutating T3.
 * @returns {Promise<object>} the dispatch result, plus `clearedRequests` (ids) and `interruptedRuns` when an orphan was cleared
 */
export async function settleThread(token, threadId, deps = {}) {
  if (deps.dryRun) {
    const projection = await (deps.getThreadProjectionOverWs ?? getThreadProjectionOverWs)(token, threadId, deps);
    return checkSettleBlockers(projection, threadId);
  }
  const settle = () => dispatchSimple(token, buildSettleCommand(threadId), deps);
  try {
    return await settle();
  } catch (e) {
    if (!SETTLE_BLOCKED_RE.test(e?.message ?? "")) throw e;
    let projection;
    try {
      projection = await getThreadProjectionOverWs(token, threadId, deps);
    } catch {
      throw e;
    }
    const blocking = blockingRequests(projection);
    const orphaned = new Set(orphanedRequests(projection).map((r) => r.id));
    // Nothing waits any more (answered meanwhile), or something still answerable does: as T3 said.
    if (!blocking.length || blocking.some((r) => !orphaned.has(r.id))) throw e;
    const runs = blocking.map((r) => runOfRequest(projection, r));
    // A request whose run can't be told: nothing is interrupted (it could be a live run), and the bot is told to archive.
    if (runs.some((id) => !id)) throw providerSessionGone(threadId, blocking, "its run can't be told");
    const runIds = [...new Set(runs)];
    try {
      for (const runId of runIds) await dispatchOrchestrationCommand(token, buildRunInterruptCommand({ threadId, runId }), deps);
    } catch (ie) {
      throw providerSessionGone(threadId, blocking, `T3 refused to interrupt its run: ${redactedError(ie)}`);
    }
    let result;
    try {
      result = await settle();
    } catch (se) {
      if (SETTLE_BLOCKED_RE.test(se?.message ?? "")) throw providerSessionGone(threadId, blocking, "still pending after its run was interrupted");
      throw se;
    }
    return { ...result, clearedRequests: blocking.map((r) => r.id), interruptedRuns: runIds };
  }
}
