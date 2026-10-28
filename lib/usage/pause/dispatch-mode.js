import { findActiveRun, turnCapabilitiesForActiveRun } from "../../backend/t3/thread-control.js";

/**
 * How the pause message reaches a running turn without interrupting anything: steered in when the
 * provider steers without cutting off a running tool (T3's `activeSteeringInterruptsTools`; Codex),
 * else queued behind the turn (Claude, whose steering interrupts the running tool), else not at all.
 * Never `restart_active`, which interrupts the turn.
 * @returns {{ mode: "steer" | "queue" | "none" | "idle", dispatchMode?: object }}
 */
export function pauseDispatchMode(projection) {
  const active = findActiveRun(projection);
  if (!active) return { mode: "idle" };
  const turns = turnCapabilitiesForActiveRun(projection, active);
  if (turns?.supportsActiveSteering === true && turns.activeSteeringInterruptsTools !== true) {
    return { mode: "steer", dispatchMode: { type: "steer_active", targetRunId: active.id } };
  }
  if (turns?.supportsQueuedMessages === true) return { mode: "queue", dispatchMode: { type: "queue_after_active" } };
  return { mode: "none" };
}
