import { getShellSnapshot } from "./client.js";
import { getThreadProjectionOverWs } from "./thread-control.js";
import { helpersWaiting, requestCreatedMs } from "../../wake/helpers.js";

/**
 * The requests a T3 thread's delegated helpers wait on, read from their projections: what `read` lists for the thread
 * and where `approve` and `answer` on it send an answer. The helpers are found as the watcher finds them (lib/wake/helpers.js
 * helpersWaiting, on T3's shell), so a wake about a helper's request and the command that answers it name the same one.
 * The shell is read only when the thread's projection lists a delegated task still live (`subagents`, delegate_task's
 * being `origin: "app_owned"`): a thread with none has no helper to wait on, its helpers' helpers included.
 */

const LIVE_STATUSES = new Set(["pending", "running", "waiting"]);

/** The projection lists a delegate_task helper still pending, running or waiting. */
export function hasLiveHelper(projection) {
  return (projection?.subagents ?? []).some((s) => s?.origin === "app_owned" && typeof s.childThreadId === "string" && LIVE_STATUSES.has(s.status));
}

/**
 * The thread's delegated helpers waiting on a request, oldest request first, each `{ threadId, title, runtimeMode,
 * projection }`; a helper whose projection can't be read is left out.
 * @param {string} token
 * @param {object} projection the thread's own projection
 */
export async function helperProjections(token, projection, deps = {}) {
  const threadId = projection?.thread?.id;
  if (!threadId || !hasLiveHelper(projection)) return [];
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
 * delegated helper that has it (with none named, the one with the oldest of that kind pending). Else the thread
 * itself, whose own check then says what is missing.
 * @param {{ requestId?: string, want: "approval" | "question" }} ask
 * @returns {Promise<{ threadId: string, projection: object }>}
 */
export async function requestThread(token, threadId, { requestId, want }, deps = {}) {
  const projection = await getThreadProjectionOverWs(token, threadId, deps);
  const has = (p) => (requestId ? (p?.runtimeRequests ?? []).some((r) => r.id === requestId) : pendingOfKind(p, want).length > 0);
  if (has(projection)) return { threadId, projection };
  const oldest = (h) => Math.min(...pendingOfKind(h.projection, want).map(requestCreatedMs));
  const helpers = (await helperProjections(token, projection, deps)).filter((h) => has(h.projection));
  const found = requestId ? helpers[0] : helpers.map((h) => ({ h, at: oldest(h) })).sort((a, b) => a.at - b.at)[0]?.h;
  return found ? { threadId: found.threadId, projection: found.projection } : { threadId, projection };
}

/** The `helperThreadId` an answer reports when it went to a helper of the thread asked (`asked`) rather than the thread. */
export const viaHelper = (asked, threadId) => (threadId !== asked ? { helperThreadId: threadId } : {});
