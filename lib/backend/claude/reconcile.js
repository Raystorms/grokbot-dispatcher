import { redactSecrets } from "../../redact.js";
import { hasHookEvents, writeHookEvent } from "../../sessions/hook-events.js";
import { createSessionStream } from "../../sessions/session-feed.js";
import { isRecord, isSessionDone, readSessionRegistry } from "../../state/session-registry.js";
import { agentActivity, findAgent, listAgents } from "./agents.js";
import { BACKEND } from "./sessions.js";
import { readStatusFiles } from "./status-file.js";
import { readTranscript } from "./transcript.js";
import { hasPendingRemoteControlOff, processRemoteControlOff, RC_OFF_POLL_MS } from "./rc-settle.js";

/**
 * The claude backend's watcher feed (`events.stream`): the shared session stream (lib/sessions/session-feed.js,
 * which applies the hooks' events), plus a look at Claude Code's own status for what the hooks don't report. Claude
 * Code runs no Stop hook when the user interrupts a turn, and a session's process can end without its SessionEnd hook
 * (the background service stopped, the machine slept); so a session the registry still shows working whose process
 * is idle gets a `turn-ended` event, and one whose process is gone a `session-ended` one; one still waiting on an
 * approval whose process is working again (the user answered it in the session: no hook says so) gets an
 * `approval-resolved` one, so the approval's wake isn't re-sent. They go through the hook inbox like the hooks' own,
 * so the same code applies them.
 *
 * Where it looks: every STATUS_POLL_MS, Claude Code's status files (status-file.js), which need no process. A
 * session they have no answer for (no record with a status: an older Claude Code, a missing or unreadable file, a
 * process that never showed in them) is asked of `claude agents --json` instead, every RECONCILE_MS while a turn may
 * run in it (busy, or waiting on an approval), else every RECONCILE_IDLE_MS. A session whose record this stream saw is
 * gone once its record is (its process ended), with no `claude agents` to ask, after GONE_HOLD_MS without it (a
 * follow-up restarts the process, which takes a second or two). Nothing is looked at for a session that is stopped or
 * done (settled or archived: isSessionDone).
 *
 * When: nothing is written while the inbox still holds events (a hook on its way says it first), or for a session
 * whose state changed in the last QUIET_MS; but a status file's own change that came after the session's last change
 * and has lasted STATUS_HOLD_MS is acted on at once (Claude Code sets the status after its Stop hook has run, so a
 * hook's event is in the inbox by then), so a turn end the hooks missed is caught within a few seconds. Beside it,
 * every RC_OFF_POLL_MS, a settled session whose Remote Control is still to be turned off gets that done
 * (rc-settle.js), one at a time.
 */

export const STATUS_POLL_MS = 2_000;
export const STATUS_HOLD_MS = 3_000;
export const GONE_HOLD_MS = 10_000;
export const RECONCILE_MS = 15_000;
export const RECONCILE_IDLE_MS = 60_000;
export const QUIET_MS = 20_000;

/** A turn may run in the session: the registry says busy or waiting on an approval, or a turn it saw start hasn't ended. */
const mayRun = (rec) => rec.state === "busy" || rec.state === "waiting-approval" || rec.activity?.runStatus === "running";

/**
 * The status file's own change came after the session's last change in the registry and has lasted STATUS_HOLD_MS
 * (only a status file's record says when its status changed, `statusAt`; a `claude agents` entry never does).
 */
const settledAfter = (agent, rec, now) => Number.isFinite(agent?.statusAt) && agent.statusAt >= Date.parse(rec.stateAt ?? "") && now - agent.statusAt >= STATUS_HOLD_MS;

/**
 * The events that bring the registry in line with what Claude Code says (none while the inbox holds events).
 * `seqBefore` (threadId -> the record's `seq` when the look began): a session that changed since is left alone, as
 * what Claude Code said may be older than what its hooks said meanwhile.
 * @param {object[]} agents its sessions as `claude agents --json` (agents.js agentEntry) or the status files
 *   (status-file.js statusEntry) give them; a session with none is gone
 * @param {{ now?: number, sessions?: object[], seqBefore?: Map<string, number> }} [opts]
 * @returns {{ sessionId: string, event: string, message?: string }[]}
 */
export function reconcileEvents(agents, { now = Date.now(), sessions, seqBefore } = {}) {
  const own = sessions ?? ownSessions();
  const out = [];
  for (const rec of own) {
    if (rec.state === "stopped" || isSessionDone(rec)) continue;
    if (seqBefore && seqBefore.get(rec.threadId) !== rec.seq) continue;
    const agent = findAgent(agents, { sessionId: rec.sessionId });
    if (now - Date.parse(rec.stateAt ?? "") < QUIET_MS && !settledAfter(agent, rec, now)) continue;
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
 * The stream: the shared one, and the reconcile timer beside it. The timer runs every `pollMs` and reads the status
 * files (`readStatus`, null when they can't answer); `claude agents` is asked only for the sessions they don't answer
 * for, at most every `reconcileMs` while a turn may run in one of them, else every `idleReconcileMs`.
 * @param {{ onValues: Function, log?: Function, timers?: object, tickMs?: number, now?: () => number, pollMs?: number,
 *   reconcileMs?: number, idleReconcileMs?: number, goneHoldMs?: number, readStatus?: () => object[] | null,
 *   listAgents?: () => Promise<object[]> }} deps
 */
export function createClaudeStream({
  onValues,
  log = () => {},
  timers,
  tickMs,
  now,
  pollMs = STATUS_POLL_MS,
  reconcileMs = RECONCILE_MS,
  idleReconcileMs = RECONCILE_IDLE_MS,
  goneHoldMs = GONE_HOLD_MS,
  readStatus = () => readStatusFiles(),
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
  /**
   * Sessions whose record (with a status) this stream saw in the status files, and for each of them now without an
   * answer, since when and why (`gone`: no record; `no-status`: a record with no status). Each why counts on its own.
   */
  const seen = new Set();
  const unanswered = new Map();
  const look = async () => {
    timer = null;
    if (stopped) return;
    let listFailure = null;
    try {
      const live = ownSessions().filter((r) => r.state !== "stopped" && !isSessionDone(r));
      const liveIds = new Set(live.map((r) => r.sessionId));
      for (const id of seen) if (!liveIds.has(id)) seen.delete(id);
      for (const id of unanswered.keys()) if (!liveIds.has(id)) unanswered.delete(id);
      if (live.length && !hasHookEvents(BACKEND)) {
        const seqBefore = new Map(live.map((r) => [r.threadId, r.seq]));
        const files = readStatus()?.filter((a) => a.kind === "background") ?? null;
        const at = clock();
        // What the status files say of each session: its record's status, or (a record they showed before, gone
        // GONE_HOLD_MS) that its process ended. A seen session whose record is gone, or has no status, for less than
        // that (a follow-up restarting the process; a new process before its first status) is left for the next
        // look; one with no status for longer (its new process writes none) and the rest need `claude agents`.
        const answered = new Set();
        const open = [];
        for (const rec of live) {
          const id = rec.sessionId;
          const entry = files && findAgent(files, { sessionId: id });
          if (entry?.status) {
            unanswered.delete(id);
            seen.add(id);
            answered.add(id);
          } else if (files && seen.has(id)) {
            const why = entry ? "no-status" : "gone";
            if (unanswered.get(id)?.why !== why) unanswered.set(id, { why, since: at });
            if (at - unanswered.get(id).since < goneHoldMs) continue;
            if (entry) open.push(rec);
            else answered.add(id);
          } else {
            open.push(rec);
          }
        }
        let agents = (files ?? []).filter((a) => answered.has(a.sessionId));
        if (open.length && clock() - lastAsked >= (open.some(mayRun) ? reconcileMs : idleReconcileMs)) {
          lastAsked = clock();
          const openIds = new Set(open.map((r) => r.sessionId));
          // The listing is slow: a hook that fired meanwhile (still in the inbox, or already applied, which changed
          // the session's `seq`) says what happened, and an event written behind it could end the next turn. From
          // here on nothing waits, so only a hook landing in the same few milliseconds can slip in. A listing that
          // fails leaves those sessions for its next try; what the files said of the others still counts.
          try {
            agents = [...agents, ...(await list()).filter((a) => openIds.has(a.sessionId))];
            for (const id of openIds) answered.add(id);
          } catch (e) {
            listFailure = e;
          }
        }
        if (answered.size && !hasHookEvents(BACKEND)) {
          const sessions = ownSessions().filter((r) => answered.has(r.sessionId));
          for (const ev of reconcileEvents(agents, { now: clock(), sessions, seqBefore })) {
            writeHookEvent({ backend: BACKEND, ...ev }, now ? { now } : {});
            log("session-reconciled", { backend: BACKEND, sessionId: ev.sessionId, hookEvent: ev.event });
          }
        }
      }
      if (listFailure) throw listFailure;
      if (lastError) log("session-reconcile-recovered", { backend: BACKEND });
      lastError = null;
    } catch (e) {
      const msg = redactSecrets(e?.message ?? String(e));
      if (msg !== lastError) log("session-reconcile-failed", { backend: BACKEND, error: msg });
      lastError = msg;
    }
    if (!stopped) timer = t.setTimeout(look, pollMs);
  };
  return {
    start: () => {
      inner.start();
      timer = t.setTimeout(look, pollMs);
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
