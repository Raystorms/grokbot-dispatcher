import { randomBytes } from "node:crypto";
import { leadMerges } from "./brief.js";
import { cliCommand } from "./guard-context.js";
import { isWorkerActive, listWorkerCheckouts, markWorkerCheckout, workerCheckoutFor } from "../state/worker-checkouts.js";

/**
 * The note a delegated task starts with when its parent asked for a checkout of its own, and what a session's prompts tell
 * the harness: that note's ticket, and who merges.
 */

const FIRST_LINE = "This task has its own checkout, apart from its parent's.";
const TICKET_RE = new RegExp(`^${FIRST_LINE.replace(/[.']/g, "\\$&")}[\\s\\S]{0,400}?--ticket (w[0-9a-f]{8})\\b`, "m");

export const newTicket = () => `w${randomBytes(4).toString("hex")}`;

/**
 * The task with the note in front: the command that gets the checkout (the worker runs it, so its parent doesn't wait for
 * it and several get theirs side by side), and where to work after.
 */
export function withCheckoutNote(task, { ticket, repoPath, base }) {
  const command = cliCommand(["worktree", "--worker", "--ticket", ticket, "--repo-path", repoPath, "--base", base]);
  return [
    `${FIRST_LINE} Get it first:`,
    `  ${command}`,
    "It prints `path` and `branch`: a warm checkout that was free, or a new one when none was. Work only there: in Claude Code, call EnterWorktree with that `path`; otherwise `cd` into it in each command and edit files by their full path. The folder this task started in is its parent's, so change nothing there. Dependencies may be from an earlier task: run the install again if the lockfile differs. Commit on `branch`, and give both in your report.",
    "",
    task,
  ].join("\n");
}

/**
 * Takes what a prompt says into the session's record, and returns the notes it calls for. The ticket counts only in the
 * first prompt, where the harness put it; who merges is whatever was said last.
 */
export function applyBrief(event, session) {
  const first = !session.prompts;
  session.prompts = (session.prompts ?? 0) + 1;
  const merges = leadMerges(event.prompt);
  if (merges !== null) session.leadMerges = merges;
  if (first) {
    const ticket = TICKET_RE.exec(event.prompt)?.[1];
    if (ticket) session.ticket = ticket;
    return [];
  }
  if (!session.ticket) return [];
  // A follow-up: the checkout is this worker's again, unless another one got it since.
  if (markWorkerCheckout((c) => c.ticket === session.ticket, { done: false })) return [];
  return workerCheckoutFor(session.ticket) ? [] : ["This task's checkout was given to another task after it finished (its branch is kept). Before changing files, run the `worktree --worker` command from the top of this task again, with `--branch <that branch>`."];
}

/**
 * A tool call of a worker that has a checkout: its own again, when its turn or the subagent had ended. No prompt tells of
 * that for a subagent continued later, nor for a task another Stop hook sent back to work. A subagent's that went to
 * someone else since is `lost`, and the worker-checkout guard keeps it from changing it.
 */
export function continueWorker(event, session) {
  const own = event.agentId ? (c) => c.agentId === event.agentId && c.sessionId === event.sessionId : (c) => Boolean(session.ticket) && c.ticket === session.ticket;
  if (!event.agentId && !session.ticket) return;
  const record = listWorkerCheckouts().findLast(own);
  if (record && !isWorkerActive(record)) markWorkerCheckout(own, { done: false });
  if (!event.agentId) return;
  if (record) session.checkout = { path: record.path, branch: record.branch };
  session.lost = record ? undefined : session.checkout;
}
