/**
 * The work a T3 thread has handed off and is still waiting on, in the backend contract's neutral shape
 * (`events.pendingWork`, lib/backend/index.js): [{ id, kind, awaited, description? }].
 *
 * T3 lists it in the shell thread's `pendingBackgroundTasks` ({ taskId, kind, description?, parentTaskId?,
 * awaited?, childThreadId? }), and only while no run of the thread is going and its latest run has ended
 * (an empty list while a run is going says nothing). Kinds (pingdotgg/t3code, orchestrationV2.ts):
 * - `subagent`: a delegated task (T3's delegate_task, or a provider's own subagent). Its result starts a new
 *   run of the thread.
 * - `command`: a background shell command the agent started (Claude's background Bash).
 * - `monitor`: a watch, such as T3's pull-request watch (`pull-request-watch:<host>/<repo>#<n>`), which posts
 *   an update into the thread (a new run) when the pull request changes, and lasts until it is merged or closed.
 * - `background_task`: any other background work, also what T3 decodes a kind it doesn't know as.
 * `awaited: true` means the agent declared it resumes when that work ends (T3's background-wait tool;
 * pull-request watches always carry it). T3 itself holds the thread as still working while any entry is
 * awaited or is a subagent or background task (`backgroundWorkHoldsCompletion`): a command or monitor the
 * agent did not say it waits on may be a dev server left running, so it holds nothing. The same rule is
 * `awaited` here.
 */

const KINDS = new Map([
  ["subagent", "subagent"],
  ["command", "command"],
  ["monitor", "monitor"],
]);
/** Kinds whose end always comes back to the thread, awaited or not. */
const ALWAYS_AWAITED = new Set(["subagent", "task"]);
const DESCRIPTION_MAX = 1000;

/**
 * @param {object} shellThread a T3 shell thread (snapshot or stream value)
 * @returns {{ id: string, kind: "subagent" | "command" | "monitor" | "task", awaited: boolean, description?: string }[]}
 */
export function pendingWork(shellThread) {
  const tasks = shellThread?.pendingBackgroundTasks;
  if (!Array.isArray(tasks)) return [];
  const out = [];
  for (const t of tasks) {
    if (!t || typeof t !== "object") continue;
    const id = String(t.taskId ?? t.childThreadId ?? "");
    const kind = KINDS.get(t.kind) ?? "task";
    const description = typeof t.description === "string" ? t.description.slice(0, DESCRIPTION_MAX).trim() : "";
    out.push({ id, kind, awaited: t.awaited === true || ALWAYS_AWAITED.has(kind), ...(description ? { description } : {}) });
  }
  return out;
}
