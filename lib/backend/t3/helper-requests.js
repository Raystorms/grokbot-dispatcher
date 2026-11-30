import { getShellSnapshot } from "./client.js";
import { getThreadProjectionOverWs } from "./thread-control.js";
import { helpersWaiting } from "../../wake/helpers.js";

/**
 * The requests a T3 thread's delegated helpers wait on, read from their projections: what `read` lists for the thread
 * and where `approve` and `answer` on it send an answer. The helpers are found as the watcher finds them (lib/wake/helpers.js
 * helpersWaiting, on T3's shell), so a wake about a helper's request and the command that answers it name the same one.
 * For `read`, the shell is read only when the thread's projection lists a task with a thread of its own (`subagents`,
 * its `childThreadId`) that hasn't ended, so a plain read of a thread with none costs nothing more; `approve` and
 * `answer` always look (requestThread), so they answer whatever request a wake named.
 */

/** At most this many of a thread's tasks are looked in for a request answered since. */
const MAX_TASKS = 8;

/** A delegated task's statuses once it has ended (send-landing.js reads `subagents` the same way). */
const ENDED_STATUSES = new Set(["completed", "failed", "cancelled", "interrupted"]);

/** The thread ids of the tasks the projection lists with a thread of their own (`ended`: those that ended too). */
const childThreadIds = (projection, { ended = false } = {}) => [
  ...new Set(
    (projection?.subagents ?? [])
      .filter((s) => typeof s?.childThreadId === "string" && s.childThreadId && (ended || !ENDED_STATUSES.has(s.status)))
      .map((s) => s.childThreadId),
  ),
];

/** The projection lists a delegated task with a thread of its own that hasn't ended. */
export const hasLiveHelper = (projection) => childThreadIds(projection).length > 0;

/**
 * The thread's delegated helpers waiting on a request, oldest request first, each `{ threadId, title, runtimeMode,
 * projection }`; a helper whose projection can't be read is left out.
 * @param {string} token
 * @param {object} projection the thread's own projection
 * @param {{ always?: boolean }} [opts] `always`: read the shell even when the projection lists no live task
 */
export async function helperProjections(token, projection, deps = {}, { always = false } = {}) {
  const threadId = projection?.thread?.id;
  if (!threadId || (!always && !hasLiveHelper(projection))) return [];
  const shell = await getShellSnapshot(token, deps);
  const helpers = helpersWaiting(threadId, [...(shell?.threads ?? []), ...(shell?.archivedThreads ?? [])]);
  const read = await Promise.all(helpers.map((h) => getThreadProjectionOverWs(token, h.threadId, deps).catch(() => null)));
  return helpers.map(({ request: _r, ...h }, i) => ({ ...h, projection: read[i] })).filter((h) => h.projection);
}

const isQuestion = (r) => r?.kind === "user_input";
const pendingOfKind = (p, want) =>
  (p?.runtimeRequests ?? []).filter((r) => r?.status === "pending" && r.kind !== "auth_refresh" && (want === "question" ? isQuestion(r) : !isQuestion(r)));

/**
 * The thread a request is answered on, with its projection: `threadId` itself when it has the request (`requestId`,
 * pending or not, so an answered one still says so) or, with none named, one of the kind wanted pending; else the
 * delegated helper that has it. With none named: the one helper with that kind pending, refused when several are, as
 * the thread's own several are (`any`: the oldest's, for `approve --all`). A named request no helper waits on any more
 * is looked up in the thread's own tasks' threads, so one answered meanwhile still says so. Else the thread itself,
 * whose own check then says what is missing.
 * @param {{ requestId?: string, want: "approval" | "question", any?: boolean }} ask
 * @returns {Promise<{ threadId: string, projection: object }>}
 */
export async function requestThread(token, threadId, { requestId, want, any = false }, deps = {}) {
  const projection = await getThreadProjectionOverWs(token, threadId, deps);
  const has = (p) => (requestId ? (p?.runtimeRequests ?? []).some((r) => r.id === requestId) : pendingOfKind(p, want).length > 0);
  if (has(projection)) return { threadId, projection };
  const helpers = (await helperProjections(token, projection, deps, { always: true })).filter((h) => has(h.projection));
  if (!requestId && !any && helpers.length > 1) {
    const ids = helpers.flatMap((h) => pendingOfKind(h.projection, want).map((r) => r.id));
    throw new Error(`Thread's delegated helpers have ${ids.length} pending ${want}s; pass --request <id> (${ids.join(", ")})`);
  }
  const found = helpers[0] ?? (requestId ? await answeredOnTask(token, projection, has, deps) : null);
  return found ? { threadId: found.threadId, projection: found.projection } : { threadId, projection };
}

/** The thread of one of the thread's own tasks, ended ones too, whose projection `has` the request (one answered since). */
async function answeredOnTask(token, projection, has, deps) {
  for (const id of childThreadIds(projection, { ended: true }).slice(0, MAX_TASKS)) {
    const p = await getThreadProjectionOverWs(token, id, deps).catch(() => null);
    if (has(p)) return { threadId: id, projection: p };
  }
  return null;
}

/** The `helperThreadId` an answer reports when it went to a helper of the thread asked (`asked`) rather than the thread. */
export const viaHelper = (asked, threadId) => (threadId !== asked ? { helperThreadId: threadId } : {});
