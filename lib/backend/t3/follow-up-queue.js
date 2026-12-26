import { runLimitStop } from "../../wake/run-status.js";

/** In T3 Nightly the three lanes keep their own queue order. The oldest head goes first, with ties in lane order. */
function deliveryOrder(queued, messages) {
  const lanes = [[], [], []];
  queued.sort((a, b) => (a.queuePosition ?? a.ordinal) - (b.queuePosition ?? b.ordinal) || a.ordinal - b.ordinal);
  for (const run of queued) {
    const message = messages.get(run.userMessageId);
    const lane = message?.delegatedCompletion !== undefined ? 0 : message?.notification ? 1 : 2;
    lanes[lane].push(run);
  }
  const order = [];
  const offsets = [0, 0, 0];
  while (order.length < queued.length) {
    let first;
    let index;
    for (const [i, lane] of lanes.entries()) {
      const run = lane[offsets[i]];
      if (run && (!first || Date.parse(run.requestedAt) < Date.parse(first.requestedAt))) {
        first = run;
        index = i;
      }
    }
    order.push(first);
    offsets[index]++;
  }
  return order;
}

/** T3 resolves these against the thread when they start. Their stored selections never override a later send. */
function followsThread(message) {
  const buffered = message?.createdBy === "agent" && message.creationSource === "provider";
  return message?.delegatedCompletion !== undefined || message?.followsThreadSelection === true ||
    (message?.notification?.source?.kind === "monitor" && !buffered);
}

/** The last executed run wins even if a held run with an earlier ordinal finished later. */
function usageHoldsQueue(projection, instanceId, nowMs) {
  const end = (run) => run.completedAt ? Date.parse(run.completedAt) : Infinity;
  const executed = projection.runs
    .filter((run) => run.status !== "queued" && !(run.status === "cancelled" && !run.startedAt))
    .sort((a, b) => end(b) - end(a) || b.ordinal - a.ordinal);
  const last = executed.find((r) => (r.providerInstanceId ?? r.modelSelection?.instanceId) === instanceId);
  if (last?.status !== "failed") return false;
  const limit = runLimitStop(projection, last.id);
  return Boolean(limit && (last === executed[0] || Date.parse(limit.resetAt) > nowMs));
}

/** Before dispatch, T3 starts a runnable queued message even in the gap between active turns. */
export function followUpQueue(projection, nowMs = Date.now()) {
  const current = projection.thread?.modelSelection;
  const queued = (projection.runs ?? []).filter((run) => run.status === "queued");
  if (!queued.length) return { tail: current, startsFirst: false };
  const messages = new Map((projection.messages ?? []).map((message) => [message.id, message]));
  const order = deliveryOrder(queued, messages);
  const fixed = (run) => !followsThread(messages.get(run.userMessageId));
  const tail = order.findLast(fixed)?.modelSelection ?? current;
  const next = order.find((run) => !run.queueHeld);
  const instanceId = next && fixed(next) ? next.modelSelection?.instanceId ?? next.providerInstanceId ?? current?.instanceId : current?.instanceId;
  return { tail, startsFirst: Boolean(next && !usageHoldsQueue(projection, instanceId, nowMs)) };
}
