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
 * What holds the thread's wake (`awaited` here): every entry; a watch alone only up to the monitor cap
 * (lib/watcher/core/planning.js isMonitorOnly). T3 shows a thread as working only while an entry is awaited or is a
 * subagent or background task, and while a monitor holds a run that a monitor's line started (`latestRunBackgroundWake`, T3's monitorHoldsWakeCompletion):
 * a command or monitor the agent did not say it waits on may be a dev server left running. The watcher holds for
 * those too: the agent's turn resumes by itself when the command ends or the monitor reports, and a turn that ended
 * on "tests running" is no result. One left running for good costs a single `stalled` wake once the thread has been
 * quiet for the stall window (lib/watcher/core/planning.js). A monitor that wakes the agent as it reports is
 * `progress: true`: work in progress, held like a command, not a watch the monitor cap lets go. A pull-request watch
 * never is: it can last for days, so a run its update or another background wake started is still capped.
 */

const PR_WATCH = /^pull-request-watch:/;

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
  if (!Array.isArray(tasks)) return [];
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
    out.push({ id, kind, awaited: true, ...(progress ? { progress: true } : {}), ...(description ? { description } : {}) });
  }
  return out;
}
