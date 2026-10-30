import { redactSecrets } from "../../redact.js";
import { hasHookEvents, writeHookEvent } from "../../sessions/hook-events.js";
import { createSessionStream } from "../../sessions/session-feed.js";
import { isRecord, isSessionDone, readSessionRegistry } from "../../state/session-registry.js";
import { agentActivity, findAgent, listAgents } from "./agents.js";
import { BACKEND } from "./sessions.js";
import { readTranscript } from "./transcript.js";
import { hasPendingRemoteControlOff, processRemoteControlOff, RC_OFF_POLL_MS } from "./rc-settle.js";

/**
 * The claude backend's watcher feed (`events.stream`): the shared session stream (lib/sessions/session-feed.js,
 * which applies the hooks' events), plus a look at `claude agents --json` for what the hooks
 * don't report. Claude Code runs no Stop hook when the user interrupts a turn, and a session's process can end
 * without its SessionEnd hook (the background service stopped, the machine slept); so a session the registry
 * still shows working whose process is idle gets a `turn-ended` event, and one whose process is gone a
 * `session-ended` one; one still waiting on an approval whose process is working again (the user answered it in the
 * session: no hook says so) gets an `approval-resolved` one, so the approval's wake isn't re-sent. They go through the hook inbox like the hooks' own, so the same code applies them.
 * Nothing is written while the inbox still holds events, or for a session whose state changed in the last
 * QUIET_MS: a hook that is on its way says it first. It looks every RECONCILE_MS while a turn may run in a session
 * (busy, or waiting on an approval), else every RECONCILE_IDLE_MS (only a process that went away is left to find),
 * and not at all for a session that is stopped or done (settled or archived: isSessionDone). Beside it, every
 * RC_OFF_POLL_MS, a settled session whose Remote Control is still to be turned off gets that done (rc-settle.js), one
 * at a time.
 */

export const RECONCILE_MS = 15_000;
export const RECONCILE_IDLE_MS = 60_000;
export const QUIET_MS = 20_000;

/** A turn may run in the session: the registry says busy or waiting on an approval, or a turn it saw start hasn't ended. */
const mayRun = (rec) => rec.state === "busy" || rec.state === "waiting-approval" || rec.activity?.runStatus === "running";

/**
 * The events that bring the registry in line with what Claude Code lists (none while the inbox holds events).
 * `seqBefore` (threadId -> the record's `seq` when the listing was asked for): a session that changed since is left
 * alone, as the listing may be older than what its hooks said meanwhile.
 * @param {object[]} agents parsed `claude agents --json` entries
 * @param {{ now?: number, sessions?: object[], seqBefore?: Map<string, number> }} [opts]
 * @returns {{ sessionId: string, event: string, message?: string }[]}
 */
export function reconcileEvents(agents, { now = Date.now(), sessions, seqBefore } = {}) {
  const own = sessions ?? ownSessions();
  const out = [];
  for (const rec of own) {
    if (rec.state === "stopped" || isSessionDone(rec)) continue;
    if (seqBefore && seqBefore.get(rec.threadId) !== rec.seq) continue;
    if (now - Date.parse(rec.stateAt ?? "") < QUIET_MS) continue;
    const agent = findAgent(agents, { sessionId: rec.sessionId });
    const activity = agentActivity(agent);
    // A turn under way, or a launch whose first prompt was never reported (an end then counts as its one turn).
    const running = rec.activity?.runStatus === "running" || (rec.state === "busy" && !(rec.activity?.turn > 0));
    if (activity === "stopped") {
      out.push({ sessionId: rec.sessionId, event: "session-ended" });
    } else if (activity === "busy" && rec.activity?.approval) {
      out.push({ sessionId: rec.sessionId, event: "approval-resolved" });
    } else if (activity === "idle" && running) {
      // The turn's own last reply only: an interrupted turn may have none, and an older one would mislead.
      const since = Date.parse(rec.activity?.runStartedAt ?? "");
      const last = readTranscript({ sessionId: rec.sessionId, cwd: rec.worktree })
        ?.items.filter((i) => i.kind === "assistant" && (!Number.isFinite(since) || Date.parse(i.at ?? "") >= since))
        .pop();
      out.push({ sessionId: rec.sessionId, event: "turn-ended", ...(last?.text ? { message: last.text } : {}) });
    }
  }
  return out;
}

const ownSessions = () => Object.values(readSessionRegistry().sessions).filter((r) => isRecord(r) && r.backend === BACKEND);

/**
 * The stream: the shared one, and the reconcile timer beside it. The timer runs every `reconcileMs`; `claude agents`
 * is asked on a run only while a turn may run, or once `idleReconcileMs` has passed since it was last asked.
 * @param {{ onValues: Function, log?: Function, timers?: object, tickMs?: number, now?: () => number,
 *   reconcileMs?: number, idleReconcileMs?: number, listAgents?: () => Promise<object[]> }} deps
 */
export function createClaudeStream({
  onValues,
  log = () => {},
  timers,
  tickMs,
  now,
  reconcileMs = RECONCILE_MS,
  idleReconcileMs = RECONCILE_IDLE_MS,
  listAgents: list = () => listAgents(),
  rcOffMs = RC_OFF_POLL_MS,
  rcOff = (deps) => processRemoteControlOff(deps),
}) {
  const inner = createSessionStream({ backend: BACKEND, onValues, log, timers, tickMs, now });
  const t = timers ?? { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h) };
  const clock = () => (now ? now() : Date.now());
  let timer = null;
  let stopped = false;
  let lastError = null;
  let lastAsked = -Infinity;
  let rcTimer = null;
  /** The Remote Control pass (rc-settle.js); its own timer, as an attach takes seconds. */
  const rcLook = async () => {
    rcTimer = null;
    if (stopped) return;
    try {
      if (hasPendingRemoteControlOff()) await rcOff({ log, listAgents: list, ...(now ? { now } : {}) });
    } catch (e) {
      log("claude-rc-off-failed", { error: redactSecrets(e?.message ?? String(e)) });
    }
    if (!stopped) rcTimer = t.setTimeout(rcLook, rcOffMs);
  };
  const look = async () => {
    timer = null;
    if (stopped) return;
    try {
      const live = ownSessions().filter((r) => r.state !== "stopped" && !isSessionDone(r));
      const due = live.some(mayRun) || clock() - lastAsked >= idleReconcileMs;
      if (live.length && due && !hasHookEvents(BACKEND)) {
        lastAsked = clock();
        const seqBefore = new Map(live.map((r) => [r.threadId, r.seq]));
        const agents = await list();
        // The listing is slow: a hook that fired meanwhile (still in the inbox, or already applied, which changed
        // the session's `seq`) says what happened, and an event written behind it could end the next turn. From
        // here on nothing waits, so only a hook landing in the same few milliseconds can slip in.
        const nowMs = now ? now() : Date.now();
        const events = hasHookEvents(BACKEND) ? [] : reconcileEvents(agents, { now: nowMs, seqBefore });
        for (const ev of events) {
          writeHookEvent({ backend: BACKEND, ...ev }, now ? { now } : {});
          log("session-reconciled", { backend: BACKEND, sessionId: ev.sessionId, hookEvent: ev.event });
        }
      }
      if (lastError) log("session-reconcile-recovered", { backend: BACKEND });
      lastError = null;
    } catch (e) {
      const msg = redactSecrets(e?.message ?? String(e));
      if (msg !== lastError) log("session-reconcile-failed", { backend: BACKEND, error: msg });
      lastError = msg;
    }
    if (!stopped) timer = t.setTimeout(look, reconcileMs);
  };
  return {
    start: () => {
      inner.start();
      timer = t.setTimeout(look, reconcileMs);
      rcTimer = t.setTimeout(rcLook, rcOffMs);
    },
    stop: () => {
      stopped = true;
      inner.stop();
      if (timer) t.clearTimeout(timer);
      if (rcTimer) t.clearTimeout(rcTimer);
      timer = null;
      rcTimer = null;
    },
    get connected() {
      return inner.connected;
    },
  };
}
