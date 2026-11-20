import { sleep as defaultSleep } from "../../timeouts.js";
import { getThreadProjectionOverWs } from "./thread-control.js";

/**
 * Where a message `send` dispatched ended up, read back from the thread projection:
 *
 * - `started`: it started a new turn (a run whose user message is this one, under way or already over);
 * - `steered`: it went into the running turn (in the thread, but no run of its own);
 * - `queued`: it waits behind the running turn, or behind a delegated task the thread waits on;
 * - `held`: it is queued, but T3 holds the queue (after an `interrupt`, or a stop that held it): it
 *   won't start until someone releases the queue (e.g. a message typed in T3's app);
 * - `stuck`: T3 accepted it, but it is queued with nothing ahead of it, or no run or message shows it,
 *   after LANDING_WAIT_MS;
 * - `cancelled`: its run ended without ever starting (a queued message cancelled, or one that failed
 *   before its turn began).
 *
 * The first four are clear at once, so it returns as soon as one shows; only `stuck` takes the wait.
 */

export const LANDING_WAIT_MS = 3000;
const LANDING_POLL_MS = 500;

const STARTED_STATUSES = new Set(["preparing", "starting", "running", "waiting", "completed", "failed", "interrupted", "cancelled", "rolled_back"]);
const ACTIVE_STATUSES = new Set(["preparing", "starting", "running", "waiting"]);
const ACTIVE_OR_DONE = new Set(["preparing", "starting", "running", "waiting", "completed"]);

/**
 * Pure: where the message is in this projection, or null while it is not clear yet.
 * @param {object} projection
 * @param {string} messageId
 * @param {{ final?: boolean }} [options] `final`: the wait is over, so an unclear state is `stuck`
 * @returns {{ landed: string, runId?: string } | null}
 */
export function landingOf(projection, messageId, { final = false } = {}) {
  const runs = projection?.runs ?? [];
  const run = runs.find((r) => r?.userMessageId === messageId);
  if (run) {
    if (run.status === "queued") {
      if (run.queueHeld === true) return { landed: "held", runId: run.id };
      const ahead = runs.some((r) => r !== run && ACTIVE_STATUSES.has(r.status));
      if (ahead || waitsOnDelegatedTask(projection)) return { landed: "queued", runId: run.id };
      return final ? { landed: "stuck", runId: run.id } : null;
    }
    // Ended without ever starting (a queued message cancelled, or one that failed before its turn began).
    if (!ACTIVE_OR_DONE.has(run.status) && STARTED_STATUSES.has(run.status) && !run.startedAt) return { landed: "cancelled", runId: run.id };
    if (STARTED_STATUSES.has(run.status)) return { landed: "started", runId: run.id };
    return final ? { landed: "stuck", runId: run.id } : null;
  }
  const inThread =
    (projection?.messages ?? []).some((m) => m?.id === messageId) ||
    (projection?.turnItems ?? []).some((it) => it?.type === "user_message" && it.messageId === messageId);
  if (inThread) return { landed: "steered" };
  return final ? { landed: "stuck" } : null;
}

/** The thread waits for a delegated task's result (T3 queues a follow-up behind it). */
function waitsOnDelegatedTask(projection) {
  const tasks = projection?.thread?.pendingBackgroundTasks;
  if (Array.isArray(tasks) && tasks.some((t) => t?.kind === "subagent")) return true;
  return (projection?.subagents ?? []).some((s) => s && !["completed", "failed", "cancelled", "interrupted"].includes(s.status));
}

/**
 * Look at the thread until the message's place is clear, at most `waitMs` (each read is cut off at the
 * deadline too, so a slow or hung read never holds `send` up). Never throws: a projection that can't be
 * read gives `landed: "unknown"`.
 */
export async function observeLanding(token, threadId, messageId, deps = {}) {
  const waitMs = deps.waitMs ?? LANDING_WAIT_MS;
  const get = deps.getProjection ?? ((t, id) => getThreadProjectionOverWs(t, id, { ...deps, timeoutMs: waitMs + 500 }));
  const pollMs = deps.pollMs ?? LANDING_POLL_MS;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? defaultSleep;
  const deadline = now() + waitMs;
  let last = null;
  for (;;) {
    let projection;
    let timer;
    try {
      const left = Math.max(0, deadline - now()) + 500;
      // Not unref'd: the deadline is the promise `send` makes, so this timer must fire even when a hung
      // read leaves nothing else in the loop. It is cleared below, so it never outlives the wait.
      projection = await Promise.race([
        get(token, threadId),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(null), left);
        }),
      ]);
    } catch {
      projection = null;
    } finally {
      clearTimeout(timer);
    }
    if (projection) {
      last = projection;
      const found = landingOf(projection, messageId);
      if (found) return found;
    }
    if (now() >= deadline) break;
    await sleep(pollMs);
  }
  return last ? landingOf(last, messageId, { final: true }) : { landed: "unknown" };
}
