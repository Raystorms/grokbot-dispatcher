import { redactStrict } from "../../redact.js";
import { TERMINAL_RUN_STATUSES } from "../../wake/run-status.js";
import { findActiveRun } from "./thread-control.js";
import { oneLine } from "../../text.js";
import { STEP_TITLE_MAX, STEP_TYPES, itemIsOpen, stepText } from "./thread-read.js";

/**
 * `progress.of`: what a busy thread is doing now, from its projection, in one line's worth of fields, so a bot
 * sees how far a thread got in `threads --bot` without a `read` of each. T3 keeps no todo list or plan for a running
 * turn (`plans` holds only plan-mode proposals), so this is what the turn shows: the step running now (or the last
 * one), the delegated tasks still out and the first line of the turn's latest message. Step titles are commands and
 * tool inputs: they pass through redactStrict, as text in a wake does (the line goes to the bot), before they are
 * clipped, so a secret cut at the limit is still caught whole.
 */

const LINE_MAX = 160;

/** The first non-blank line of `text`, redacted, then clipped to `max`. */
const firstLine = (text, max = LINE_MAX) => {
  const line = String(text ?? "").split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "";
  return oneLine(redactStrict(line), max);
};
/** A step: what `read --steps` counts as one, but a delegated task (those are `waitingOn`). */
const isStep = (item) => STEP_TYPES.has(item.type) && item.type !== "subagent";

/**
 * The run a progress line is about: the active one, else the latest by ordinal while it has not ended (queued, say).
 * A latest run that ended is the turn before: no line, rather than that turn's steps passed off as the current one's.
 */
function currentRun(projection) {
  const active = findActiveRun(projection);
  if (active) return active;
  const latest = [...(projection?.runs ?? [])].sort((a, b) => (b.ordinal ?? 0) - (a.ordinal ?? 0))[0] ?? null;
  return latest && !TERMINAL_RUN_STATUSES.has(latest.status) ? latest : null;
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
  const steps = items.filter(isStep);
  const openStep = [...steps].reverse().find(itemIsOpen);
  const step = openStep ?? steps.at(-1) ?? null;
  const waitingOn = items
    .filter((it) => it.type === "subagent" && itemIsOpen(it))
    .map((it) => firstLine(it.title ?? "delegated task"))
    .slice(0, 3);
  const message = [...items].reverse().find((it) => it.type === "assistant_message" && String(it.text ?? "").trim());
  return {
    runId: run.id,
    state: run.status ?? null,
    since: run.startedAt ?? run.requestedAt ?? null,
    steps: steps.length,
    ...(step ? { step: { title: oneLine(redactStrict(stepText(step)), STEP_TITLE_MAX), open: itemIsOpen(step), since: step.startedAt ?? null } } : {}),
    ...(waitingOn.length ? { waitingOn } : {}),
    ...(message ? { lastMessage: firstLine(message.text) } : {}),
  };
}
