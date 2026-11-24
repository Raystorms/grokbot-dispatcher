import { findActiveRun, turnCapabilitiesForActiveRun } from "./thread-control.js";
import { newCommandId, newMessageId } from "./ws-rpc.js";

/**
 * The low-usage pause's messages in T3's terms (lib/watcher/core/pause/actions.js sends them through the
 * contract's `events.messageIds`, `events.deliveryFor` and `events.message`).
 */

/** Fresh ids for one message: sent again with the same ids (a retry, a restart), T3 applies it once. */
export function pauseMessageIds() {
  return { commandId: newCommandId(), messageId: newMessageId() };
}

/**
 * How the pause message reaches a running turn without interrupting anything: steered in when the
 * provider steers without cutting off a running tool (T3's `activeSteeringInterruptsTools`; Codex),
 * else not at all (`none`; Claude, whose steering interrupts the running tool). Never queued
 * (`queue_after_active`): a queued message starts only once the turn has ended, so it would reach a thread
 * that has already finished. Never `restart_active`, which interrupts the turn. `held`: not now, looked at again
 * later: a question or approval is pending (a message now would answer it), or the active run's provider session
 * isn't in the projection yet, so what it can take isn't known. `delivery` is T3's dispatch
 * mode, handed back to pauseMessageCommand.
 * @returns {{ mode: "steer" | "none" | "idle" | "held", delivery?: object }}
 */
export function pauseDelivery(projection) {
  if ((projection?.runtimeRequests ?? []).some((r) => r?.status === "pending")) return { mode: "held" };
  const active = findActiveRun(projection);
  if (!active) return { mode: "idle" };
  // No provider session for the run in the projection yet (a run starting, or the projection catching up): looked at
  // again. A session that doesn't say what its turns take can't be steered into.
  const sessionId = projection?.providerThreads?.find((t) => t.id === active.providerThreadId)?.providerSessionId;
  if (!sessionId || !projection?.providerSessions?.some((s) => s.id === sessionId)) return { mode: "held" };
  const turns = turnCapabilitiesForActiveRun(projection, active);
  if (turns?.supportsActiveSteering === true && turns.activeSteeringInterruptsTools !== true) {
    return { mode: "steer", delivery: { type: "steer_active", targetRunId: active.id } };
  }
  return { mode: "none" };
}

/** The `message.dispatch` command for one pause message; no `delivery`: it starts a turn at once. */
export function pauseMessageCommand(threadId, { text, commandId, messageId, delivery }) {
  return {
    type: "message.dispatch",
    commandId,
    createdBy: "user",
    creationSource: "mcp",
    threadId,
    messageId,
    text,
    attachments: [],
    dispatchMode: delivery ?? { type: "start_immediately" },
  };
}
