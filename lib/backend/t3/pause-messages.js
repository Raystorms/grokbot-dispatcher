import { findActiveRun, turnCapabilitiesForActiveRun } from "./thread-control.js";
import { newCommandId, newMessageId } from "./ws-rpc.js";

/**
 * The low-usage pause's messages in T3's terms (lib/usage/pause/actions.js sends them through the
 * contract's `events.messageIds`, `events.deliveryFor` and `events.message`).
 */

/** Fresh ids for one message: sent again with the same ids (a retry, a restart), T3 applies it once. */
export function pauseMessageIds() {
  return { commandId: newCommandId(), messageId: newMessageId() };
}

/**
 * How the pause message reaches a running turn without interrupting anything: steered in when the
 * provider steers without cutting off a running tool (T3's `activeSteeringInterruptsTools`; Codex),
 * else queued behind the turn (Claude, whose steering interrupts the running tool), else not at all.
 * Never `restart_active`, which interrupts the turn. `held`: a question or approval is pending, so a
 * message now would answer it. `delivery` is T3's dispatch mode, handed back to pauseMessageCommand.
 * @returns {{ mode: "steer" | "queue" | "none" | "idle" | "held", delivery?: object }}
 */
export function pauseDelivery(projection) {
  if ((projection?.runtimeRequests ?? []).some((r) => r?.status === "pending")) return { mode: "held" };
  const active = findActiveRun(projection);
  if (!active) return { mode: "idle" };
  const turns = turnCapabilitiesForActiveRun(projection, active);
  if (turns?.supportsActiveSteering === true && turns.activeSteeringInterruptsTools !== true) {
    return { mode: "steer", delivery: { type: "steer_active", targetRunId: active.id } };
  }
  if (turns?.supportsQueuedMessages === true) return { mode: "queue", delivery: { type: "queue_after_active" } };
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
