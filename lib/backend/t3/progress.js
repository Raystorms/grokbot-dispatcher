import { redactStrict } from "../../redact.js";
import { findActiveRun } from "./thread-control.js";
import { stepTitle } from "./thread-read.js";

/**
 * `threads.progress`: what a busy thread is doing now, from its projection, in one line's worth of fields, so a bot
 * sees how far a thread got in `threads --bot` without a `read` of each. T3 keeps no todo list or plan for a running
 * turn (`plans` holds only plan-mode proposals), so this is what the turn shows: the step running now (or the last
 * one), the delegated tasks still out and the first line of the turn's latest message. Step titles are commands and
 * tool inputs: they pass through redactStrict, as text in a wake does (the line goes to the bot).
 */

const LINE_MAX = 160;
const OPEN = new Set(["running", "pending", "waiting", "in_progress", "inProgress"]);
const STEP_TYPES = new Set(["command_execution", "dynamic_tool", "mcp_tool_call", "file_change", "file_search", "web_search"]);

const firstLine = (text) => {
  const line = String(text ?? "").split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "";
  return line.length > LINE_MAX ? `${line.slice(0, LINE_MAX - 1)}…` : line;
};
const isOpen = (item) => item?.streaming === true || OPEN.has(item?.status);

/** The run a progress line is about: the active one, else the latest by ordinal. */
function currentRun(projection) {
  const active = findActiveRun(projection);
  if (active) return active;
  return [...(projection?.runs ?? [])].sort((a, b) => (b.ordinal ?? 0) - (a.ordinal ?? 0))[0] ?? null;
}

/**
 * `{ runId, state, since, step?, waitingOn?, lastMessage?, steps }` for the thread's current run, or null when it has
 * none. `step`: `{ title, open, since }`, the step running now, else the turn's last one. `waitingOn`: titles of the
 * delegated tasks still running (at most 3). `steps`: how many steps the turn has taken.
 */
export function threadProgress(projection) {
  const run = currentRun(projection);
  if (!run?.id) return null;
  const items = (projection?.visibleTurnItems ?? []).map((v) => v?.item).filter((it) => it?.runId === run.id);
  const steps = items.filter((it) => STEP_TYPES.has(it.type));
  const openStep = [...steps].reverse().find(isOpen);
  const step = openStep ?? steps.at(-1) ?? null;
  const waitingOn = items
    .filter((it) => it.type === "subagent" && isOpen(it))
    .map((it) => redactStrict(firstLine(it.title ?? "delegated task")))
    .slice(0, 3);
  const message = [...items].reverse().find((it) => it.type === "assistant_message" && String(it.text ?? "").trim());
  return {
    runId: run.id,
    state: run.status ?? null,
    since: run.startedAt ?? run.requestedAt ?? null,
    steps: steps.length,
    ...(step ? { step: { title: redactStrict(stepTitle(step)), open: isOpen(step), since: step.startedAt ?? null } } : {}),
    ...(waitingOn.length ? { waitingOn } : {}),
    ...(message ? { lastMessage: redactStrict(firstLine(message.text)) } : {}),
  };
}
