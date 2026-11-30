import { isNarrowerRuntimeMode } from "../backend/default.js";
import { oneLine } from "../text.js";

/**
 * Delegated helpers: the threads T3's delegate_task starts for a thread (its children), and the requests they wait on.
 * Pure; reads T3 shell threads (OrchestrationV2ThreadShell, pingdotgg/t3code packages/contracts/src/orchestrationV2.ts).
 *
 * T3 lists a live helper in its shell as a thread of its own: `lineage` { parentThreadId, relationshipToParent:
 * "subagent", rootThreadId }, its own `runtimeMode`, and the request it waits on in its own `pendingRuntimeRequest`
 * ({ id, kind, createdAt, userOnly? }); the thread that delegated it shows none of it. So a helper started in a mode
 * narrower than its parent's (delegate_task given a `runtimeMode`) can sit waiting on an approval while its parent looks
 * idle. The parent's wakes and `read` take the helper's request up as the parent's (lib/wake/derive.js, the T3
 * backend's read and approve). As T3 rolls a helper's wait up to its parent ("Input needed", its subagentAwaitsUser),
 * left out are a provider's own subagents (`creationSource: "provider"`: they ask on their parent already) and
 * `auth_refresh` requests (a provider sign-in only the user can do).
 */

/** How many helper levels are followed up to the thread that delegated them (a helper delegating in turn). */
const MAX_LINEAGE_HOPS = 8;

/** A live thread delegate_task started (not a provider's own subagent, not archived or deleted). */
export function isDelegatedHelper(t) {
  return t?.lineage?.relationshipToParent === "subagent" && t.creationSource !== "provider" && !t.archivedAt && !t.deletedAt;
}

/** `t` is a helper of `ancestorId`, directly or through helpers of its own; T3's lineage root when a link is not in the shell. */
function descendsFrom(t, ancestorId, threads) {
  let cur = t;
  for (let i = 0; i < MAX_LINEAGE_HOPS && cur?.lineage?.relationshipToParent === "subagent"; i++) {
    if (cur.lineage.parentThreadId === ancestorId) return true;
    cur = threads.get(cur.lineage.parentThreadId);
  }
  return !cur && t.lineage.rootThreadId === ancestorId;
}

/** When a request was asked, in ms (0 when unknown): what "oldest first" goes by. */
export const requestCreatedMs = (r) => Date.parse(r?.createdAt ?? "") || 0;

/**
 * Every delegated helper of `parentId` (helpers of helpers too) waiting on a request, oldest request first, each
 * `{ threadId, title, runtimeMode, request }` (its shell's `pendingRuntimeRequest`). `threads`: the shell threads,
 * by id or as a list.
 * @param {string} parentId
 * @param {Map<string, object> | object[] | undefined} threads
 */
export function helpersWaiting(parentId, threads) {
  const byId = Array.isArray(threads) ? new Map(threads.filter((t) => t?.id).map((t) => [t.id, t])) : threads;
  if (!parentId || !(byId instanceof Map)) return [];
  const out = [];
  for (const t of byId.values()) {
    const request = t?.pendingRuntimeRequest;
    if (!request?.id || request.kind === "auth_refresh" || !isDelegatedHelper(t) || !descendsFrom(t, parentId, byId)) continue;
    out.push({ threadId: t.id, title: t.title, runtimeMode: t.runtimeMode, request });
  }
  return out.sort((a, b) => requestCreatedMs(a.request) - requestCreatedMs(b.request));
}

/** The oldest request a delegated helper of `parentId` waits on, with its helper (helpersWaiting's first), else null. */
export const helperRequestOf = (parentId, threads) => helpersWaiting(parentId, threads)[0] ?? null;

/** The request the thread shows waiting: its own, else the oldest of its helpers' (helperRequestOf); null for none. */
export function shownRequestId(live, threads) {
  return live?.pendingRuntimeRequest?.id ?? helperRequestOf(live?.id, threads)?.request.id ?? null;
}

/** What a helper started in a narrower runtime mode than the thread that delegated it means, for the bot. */
export function narrowerWarning(mode, parentMode) {
  return `The helper runs in "${mode}", narrower than this thread's "${parentMode}", so it stops to ask for approvals: it was delegated with that runtimeMode. Leave runtimeMode out of delegate_task so a helper inherits its parent's.`;
}

/**
 * The `helper` block of a wake, or of a `read` waiting entry, about a request a delegated helper waits on: the helper's
 * thread id and title, its runtime mode, and `narrower` with a `warning` when that mode is narrower than the one the
 * thread that delegated it runs in (`parentRuntimeMode`), the reason the helper stops to ask at all.
 * @param {{ threadId: string, title?: string, runtimeMode?: string }} helper
 * @param {string | undefined} parentRuntimeMode
 */
export function helperBlock(helper, parentRuntimeMode) {
  const narrower = isNarrowerRuntimeMode(helper.runtimeMode, parentRuntimeMode);
  return {
    threadId: helper.threadId,
    title: typeof helper.title === "string" ? oneLine(helper.title, 300) : null,
    ...(typeof helper.runtimeMode === "string" ? { runtimeMode: helper.runtimeMode } : {}),
    ...(narrower ? { narrower: true, parentRuntimeMode, warning: narrowerWarning(helper.runtimeMode, parentRuntimeMode) } : {}),
  };
}
