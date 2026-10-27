/**
 * Two idle states a bot should act on, though nothing in T3 is pending:
 *
 * - `plan-ready`: the thread proposed a plan for review (T3's `hasActionableProposedPlan` on the shell,
 *   an active `proposed_plan` in the projection's plans). The plan waits for a go-ahead or changes.
 * - `asked-you`: the run is over, nothing is waiting on an answer, and the thread's last assistant
 *   reply ends with a question. The agent asked in prose instead of through a question form.
 *
 * Both are `awaiting` hints on top of the thread's state: a wake keeps its `status` (`completed`, …)
 * and adds `awaiting`; `read` adds it next to `state`.
 */

export const AWAITING_PLAN = "plan-ready";
export const AWAITING_ANSWER = "asked-you";

const BUSY = new Set(["preparing", "starting", "running", "waiting", "queued"]);
/** Only the end of a reply is looked at. */
const TAIL_MAX = 400;

/**
 * The reply ends with a question: its last non-empty line ends in "?" (also "？"), after trailing
 * markdown, quotes and brackets (`**`, `)`, `"`) are stripped.
 */
export function endsWithQuestion(text) {
  const tail = String(text ?? "").slice(-TAIL_MAX).trimEnd();
  const lines = tail.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const last = lines[lines.length - 1];
  if (!last) return false;
  return /[?？][\s*_`"'”’)\]]*$/.test(last);
}

/** The question itself: the last line, cut to 200 characters (for `read`). */
export function lastQuestionLine(text) {
  const lines = String(text ?? "").slice(-TAIL_MAX).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const last = lines[lines.length - 1] ?? "";
  return last.length > 200 ? `…${last.slice(-199)}` : last;
}

/**
 * From the shell thread (what the watcher has). `latestVisibleMessage` is the thread's newest visible
 * message: when it is the assistant's, it is the last reply.
 * @returns {"plan-ready" | "asked-you" | null}
 */
export function awaitingFromShell(shellThread) {
  if (!shellThread || shellThread.pendingRuntimeRequest?.id) return null;
  if (shellThread.activeRunId != null || BUSY.has(shellThread.status)) return null;
  if (shellThread.hasActionableProposedPlan === true) return AWAITING_PLAN;
  const msg = shellThread.latestVisibleMessage;
  if (msg?.role === "assistant" && endsWithQuestion(msg.text)) return AWAITING_ANSWER;
  return null;
}

/**
 * From a thread projection (what `read` has).
 * @param {object} projection
 * @param {{ state: string, waiting: unknown[] }} status `read`'s state and waiting list
 * @returns {{ awaiting: "plan-ready" | "asked-you", question?: string } | null}
 */
export function awaitingFromProjection(projection, { state, waiting }) {
  if (BUSY.has(state) || (Array.isArray(waiting) && waiting.length)) return null;
  const plans = projection?.plans ?? [];
  if (plans.some((p) => p?.kind === "proposed_plan" && p.status === "active")) return { awaiting: AWAITING_PLAN };
  const items = (projection?.visibleTurnItems ?? []).map((v) => v?.item).filter(Boolean);
  // The newest message, user or assistant: a question the user (or bot) already answered doesn't count.
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.type === "user_message") return null;
    if (item.type !== "assistant_message" || !String(item.text ?? "").trim()) continue;
    return endsWithQuestion(item.text) ? { awaiting: AWAITING_ANSWER, question: lastQuestionLine(item.text) } : null;
  }
  return null;
}
