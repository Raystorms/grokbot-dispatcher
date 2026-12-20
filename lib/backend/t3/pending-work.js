/**
 * The work a T3 thread has handed off and is still waiting on, in the backend contract's neutral shape
 * (`events.pendingWork`, lib/backend/index.js): [{ id, kind, awaited, progress?, description? }].
 *
 * T3 lists it in the shell thread's `pendingBackgroundTasks` ({ taskId, kind, description?, parentTaskId?,
 * awaited?, childThreadId? }), and only while no run of the thread is going and its latest run has ended
 * (an empty list while a run is going says nothing). Kinds (pingdotgg/t3code, orchestrationV2.ts):
 * - `subagent`: a delegated task (T3's delegate_task, or a provider's own subagent). Its result starts a new
 *   run of the thread.
 * - `command`: a background shell command the agent started (Claude's background Bash). Its end wakes the agent
 *   (a new run of the thread), whether or not the agent said it waits on it.
 * - `monitor`: a watch. T3's pull-request watch (`pull-request-watch:<host>/<repo>#<n>`, always `awaited`) posts an
 *   update into the thread (a new run) when the pull request changes, and lasts until it is merged or closed. A
 *   monitor the agent started on a command's output (not `awaited`) wakes it with each line it reports.
 * - `background_task`: any other background work, also what T3 decodes a kind it doesn't know as.
 *
 * Here awaited means the work holds the wake. A command can resume a turn even without T3's explicit
 * wait flag. Keep holding it unless the assistant has reported the result. Reporting monitors count
 * as progress, while a pull-request watch stays subject to the monitor cap (lib/wake/derive.js).
 */

// The shell's latest visible message can belong to a previous run. A progress update or an
// ambiguous reply isn't enough to drop a hold, even when the command looks like a server.
function reportedCompletion(thread) {
  const message = thread.latestVisibleMessage;
  if (thread.status !== "completed" || message?.role !== "assistant" || typeof message.text !== "string") return false;
  const started = Date.parse(thread.latestRunStartedAt ?? thread.latestRunRequestedAt);
  const updated = Date.parse(message.updatedAt);
  if (!Number.isFinite(started) || !Number.isFinite(updated) || updated < started) return false;
  const text = message.text.replace(/[*_`#]/g, "").trim();
  const result = /^(?:(?:the )?(?:pr|pull request) (?:is )?ready|final (?:report|summary)|done|(?:work|task|implementation) completed?)(?=[.,:!\r\n]|$)/i;
  if (!result.test(text)) return false;
  // A final report can also say "no checks pending" or describe a server left running.
  const prose = text.replace(/[:\s]+/g, " ");
  const pending = /(?<!\bno )\b(?:tests?|test run|suite|build|checks?|pipeline|ci|job|command) (?:(?:are|is) )?(?:still )?(?:running|pending|underway|ongoing|active)\b/i;
  const running = /(?:^|[.!?,;] |\b(?:still|now|currently|am|is|are|[\x27\u2019]m|[\x27\u2019]re) )running (?:[\w-]+ ){0,4}(?:tests?|test run|suite|build|checks?|pipeline|ci|job|command)\b/i;
  const waiting = /(?<!\bnot )\b(?:waiting|awaiting|in progress)\b/i;
  return !pending.test(prose) && !running.test(prose) && !waiting.test(prose);
}

const PR_WATCH = /^pull-request-watch:/;
/** Matches waits.js WAIT_WORDS_RE: a timed wait in the description uses stall hold, not the monitor cap. */
const TIMED_WAIT_DESC = /\b(?:sleep|start-sleep|wait|waiting|until|till|resume|resumes|reset|resets|pause|paused|timeout)\b|date\s+\+%s/i;

const KINDS = new Map([
  ["subagent", "subagent"],
  ["command", "command"],
  ["monitor", "monitor"],
]);
const DESCRIPTION_MAX = 1000;

/**
 * @param {object} shellThread a T3 shell thread (snapshot or stream value)
 * @returns {{ id: string, kind: "subagent" | "command" | "monitor" | "task", awaited: boolean, progress?: true, description?: string }[]}
 */
export function pendingWork(shellThread) {
  const tasks = shellThread?.pendingBackgroundTasks;
  if (!Array.isArray(tasks) || !tasks.length) return [];
  let finished;
  const progressRun = shellThread.latestRunBackgroundWake === true;
  const out = [];
  for (const t of tasks) {
    if (!t || typeof t !== "object") continue;
    const id = String(t.taskId ?? t.childThreadId ?? "");
    const kind = KINDS.get(t.kind) ?? "task";
    const description = typeof t.description === "string" ? t.description.slice(0, DESCRIPTION_MAX).trim() : "";
    // A monitor that reports into the agent's turn: its own (not awaited), or one whose line started this run; never a
    // pull-request watch.
    const progress = kind === "monitor" && !PR_WATCH.test(id) && (t.awaited !== true || progressRun);
    const explicitAwait = kind === "command" && t.awaited === true;
    const capOnly = kind === "command" && !explicitAwait && !TIMED_WAIT_DESC.test(description);
    const awaited = kind !== "command" || explicitAwait || !(finished ??= reportedCompletion(shellThread));
    out.push({
      id,
      kind,
      awaited,
      ...(explicitAwait ? { explicitAwait: true } : {}),
      ...(capOnly ? { capOnly: true } : {}),
      ...(progress ? { progress: true } : {}),
      ...(description ? { description } : {}),
    });
  }
  return out;
}
