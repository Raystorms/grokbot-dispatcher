import { existsSync, statSync } from "node:fs";
import { withFileLockAsync } from "../../json-store.js";
import { sessionSendLockFile } from "../../paths.js";
import { redactSecrets } from "../../redact.js";
import { findSession, isRecord, isSessionDone, readSessionRegistry, updateSessions } from "../../state/session-registry.js";
import { agentActivity, findAgent, listAgents } from "./agents.js";
import { runClaude } from "./cli.js";
import { disconnectRemoteControl } from "./remote-control.js";
import { BACKEND } from "./sessions.js";
import { readTailLines, transcriptPath } from "./transcript.js";

/**
 * A settled Claude Code session's Remote Control turned off, so claude.ai and the Claude app stop showing it as live.
 * Settling marks it (`claude.remoteControlOff` in the session's registry record: `{ state, reason?, at, url?,
 * attempts? }`, state `pending`, `off` or `failed`); the watcher does it (processRemoteControlOff, from the claude
 * lane's stream, reconcile.js), never the bot's command, by attaching to the session and using its own
 * `/remote-control` panel (remote-control.js), and only while no turn runs: one running keeps it pending until the
 * turn has ended. A stopped session is started again by the attach (with its saved options, so its Remote Control
 * connects again first) and stopped again afterwards. One at a time, holding the session's send lock, so no
 * follow-up is sent into it meanwhile.
 *
 * Which sessions: those launched with Remote Control (`claude.remoteControl`, launch records it), and any other whose
 * transcript says it was connected last (turned on in the session, by auto-connect, or launched before the flag was
 * recorded: remoteControlInTranscript). Others are recorded `off` (`not-on`) at once. Unsettling drops a pending one
 * (a reactivated session keeps its Remote Control; its next follow-up wakes it with its saved options, which connects
 * it again if it was launched with it).
 *
 * Claude Code wakes a session with its saved options, `--remote-control` among them, so a settled one woken again
 * (Claude Code restarts running background sessions to update them) connects again: a done session recorded `off`
 * whose transcript changed and says Remote Control is on again is marked pending again (`reconnected`).
 */

/** How much of a transcript's end is read for its Remote Control lines (they come after each connect or disconnect). */
export const RC_TAIL_MAX = 1024 * 1024;

/** How often the watcher looks for a pending one. */
export const RC_OFF_POLL_MS = 15_000;
/** A registry that still says busy while Claude Code says idle is taken for an end no hook reported after this long. */
export const STALE_BUSY_MS = 2 * 60_000;
/** A failed attempt (the screen didn't match, the attach timed out) is tried again this much later, times the attempt… */
export const RC_OFF_RETRY_MS = 5 * 60_000;
/** …up to this many attempts in all, then it stays `failed`. */
export const RC_OFF_ATTEMPTS = 3;

/**
 * What the session's transcript says of its Remote Control, the last word first: "on" (Claude Code recorded it
 * connected: a `bridge_status` line, or a `bridge-session` with an id), "off" (a `bridge-session` with none, or the
 * disconnect's own answer), or null (nothing about it, or no transcript). The transcript's format is Claude Code's own
 * and may change; this only decides whether to look, and the attach reads the session itself before it acts.
 */
export function remoteControlInTranscript(rec, deps = {}) {
  let file;
  try {
    file = deps.transcriptFile ?? transcriptPath({ sessionId: rec.sessionId, cwd: rec.worktree ?? undefined, ...(deps.configDir ? { configDir: deps.configDir } : {}) });
  } catch {
    return null;
  }
  if (!file || !existsSync(file)) return null;
  let lines;
  try {
    lines = readTailLines(file, RC_TAIL_MAX);
  } catch {
    return null;
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.includes("bridge") && !line.includes("Remote Control disconnected")) continue;
    let d;
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }
    if (d?.type === "bridge-session") return typeof d.bridgeSessionId === "string" && d.bridgeSessionId ? "on" : "off";
    if (d?.type === "system" && d.subtype === "bridge_status") return "on";
    if (d?.type === "system" && d.subtype === "local_command" && String(d.content ?? "").includes("Remote Control disconnected")) return "off";
  }
  return null;
}

/** Whether the session's Remote Control is one to turn off: launched with it, or on by its transcript. */
export function wantsRemoteControlOff(rec, deps = {}) {
  if (rec?.claude?.remoteControl === true) return true;
  return (deps.inTranscript ?? remoteControlInTranscript)(rec, deps) === "on";
}

function setOff(threadId, value, deps = {}) {
  return updateSessions((sessions, nowIso) => {
    const rec = sessions[threadId];
    if (!rec) return null;
    const claude = { ...(rec.claude ?? {}) };
    if (value === null) delete claude.remoteControlOff;
    else claude.remoteControlOff = { ...value, at: nowIso };
    rec.claude = claude;
    return claude.remoteControlOff ?? null;
  }, deps);
}

/** The outcome as settle and the setup page show it: `{ state, reason?, note }`. */
export function remoteControlOutcome(off) {
  if (!off) return null;
  const note = {
    pending: "Remote Control is still on: the watcher turns it off once the session is idle (it attaches and uses the session's own /remote-control panel), so claude.ai and the Claude app stop showing it as live.",
    off: off.reason === "not-on" ? "Remote Control wasn't on in this session: nothing to turn off." : "Remote Control is off: the session no longer shows as live at claude.ai/code or in the Claude app.",
    failed: "Remote Control could not be turned off from here (see reason): the session may still be listed at claude.ai/code and in the Claude app. Archive it there from its ⋯ menu, or open it with its `open` command and run /remote-control to disconnect.",
  }[off.state];
  return { state: off.state, ...(off.reason ? { reason: off.reason } : {}), ...(note ? { note } : {}) };
}

/**
 * `settle` / `archive`: mark the session's Remote Control to be turned off by the watcher (`pending`), or `off`
 * (`not-on`) when it isn't on; `failed` (`unsupported-platform`) where there is no pseudo-terminal to attach with
 * (Windows). One already turned off stays so.
 */
export function queueRemoteControlOff(threadId, deps = {}) {
  const rec = findSession(threadId, deps);
  if (!rec) return null;
  const now = rec.claude?.remoteControlOff;
  if (now?.state === "off" && now.reason !== "not-on") return now;
  if (!wantsRemoteControlOff(rec, deps)) return setOff(threadId, { state: "off", reason: "not-on" }, deps);
  if ((deps.platform ?? process.platform) === "win32") return setOff(threadId, { state: "failed", reason: "unsupported-platform" }, deps);
  return setOff(threadId, { state: "pending" }, deps);
}

/** `unsettle` / `unarchive`: a reactivated session's Remote Control is left as it is, and nothing is pending for it any more. */
export function clearRemoteControlOff(threadId, deps = {}) {
  if (findSession(threadId, deps)?.claude?.remoteControlOff) setOff(threadId, null, deps);
}

/** Sessions with one pending, oldest mark first. */
function pendingSessions(deps) {
  return Object.values(readSessionRegistry(deps).sessions)
    .filter((r) => isRecord(r) && r.backend === BACKEND && !r.goneAt && r.claude?.remoteControlOff?.state === "pending")
    .sort((a, b) => String(a.claude.remoteControlOff.at ?? "").localeCompare(String(b.claude.remoteControlOff.at ?? "")));
}

/** Done sessions whose Remote Control was turned off (not one that was never on). */
function offSessions(deps) {
  return Object.values(readSessionRegistry(deps).sessions).filter(
    (r) => isRecord(r) && r.backend === BACKEND && !r.goneAt && isSessionDone(r) && r.claude?.remoteControlOff?.state === "off" && r.claude.remoteControlOff.reason !== "not-on",
  );
}

/** threadId -> the transcript's size and time when it was last looked at for a reconnect (one read per change). */
const lookedAt = new Map();

/**
 * Mark pending again each done session recorded `off` whose transcript changed since it was last looked at and now
 * says Remote Control is on (woken with its saved options). Returns how many.
 */
export function rearmReconnected(deps = {}) {
  let n = 0;
  for (const rec of offSessions(deps)) {
    let stamp = null;
    try {
      const file = deps.transcriptFile ?? transcriptPath({ sessionId: rec.sessionId, cwd: rec.worktree ?? undefined, ...(deps.configDir ? { configDir: deps.configDir } : {}) });
      const st = file ? statSync(file) : null;
      stamp = st ? `${st.size}:${st.mtimeMs}` : null;
    } catch {
      stamp = null;
    }
    if (!stamp || lookedAt.get(rec.threadId) === stamp) continue;
    lookedAt.set(rec.threadId, stamp);
    if ((deps.inTranscript ?? remoteControlInTranscript)(rec, deps) !== "on") continue;
    setOff(rec.threadId, { state: "pending", reason: "reconnected" }, deps);
    (deps.log ?? (() => {}))("claude-rc-off-rearmed", { threadId: rec.threadId });
    n++;
  }
  return n;
}

/** Pending ones exist, or one turned off may have connected again (the stream's timer: cheap, a registry read). */
export const hasPendingRemoteControlOff = (deps = {}) => pendingSessions(deps).length > 0 || offSessions(deps).length > 0;

/** A turn may run in the session, by the registry. */
const mayRun = (rec) => rec.state === "busy" || rec.state === "waiting-approval" || rec.activity?.runStatus === "running";

/**
 * The watcher's pass: the first pending session that is due and has no turn running gets its Remote Control turned
 * off (at most one per pass). Never throws; returns what it did (`{ threadId, state, reason }`) or null.
 * @param {{ log?: Function, listAgents?: Function, run?: Function, disconnect?: Function, now?: () => number }} [deps]
 */
export async function processRemoteControlOff(deps = {}) {
  const log = deps.log ?? (() => {});
  const nowMs = deps.now ? deps.now() : Date.now();
  rearmReconnected({ ...deps, log });
  const due = [];
  for (const r of pendingSessions(deps)) {
    // Reactivated (a send takes the archive mark off too): nothing to do for it any more.
    if (!isSessionDone(r)) {
      setOff(r.threadId, null, deps);
      continue;
    }
    // Not on (the store's migration queues every settled session): recorded at once, no attach.
    if (!wantsRemoteControlOff(r, deps)) {
      setOff(r.threadId, { state: "off", reason: "not-on" }, deps);
      continue;
    }
    // One the registry says is busy is looked at too (turnOff asks Claude Code: an interrupt runs no Stop hook).
    if (!(Date.parse(r.claude.remoteControlOff.nextAt ?? "") > nowMs)) due.push(r);
  }
  if (!due.length) return null;
  // One `claude agents` for the pass; each due session in turn until one is attached to, so one left waiting (a turn
  // running, an approval nobody answers) never holds up the ones behind it.
  let listed = null;
  const agents = async () => (listed ??= await (deps.listAgents ?? listAgents)());
  const fresh = deps.listAgents ?? listAgents;
  for (const r of due) {
    let out;
    try {
      out = await withFileLockAsync(sessionSendLockFile(r.threadId), () => turnOff(r.threadId, { ...deps, listAgents: agents, freshAgents: fresh }, log), { lockWaitMs: 2_000 });
    } catch (e) {
      // Its lock held (a follow-up is being sent): looked at again on the next pass.
      log("claude-rc-off-skipped", { threadId: r.threadId, error: redactSecrets(e?.message ?? String(e)) });
      continue;
    }
    if (out) return out;
  }
  return null;
}

/**
 * After a disconnect the screen confirmed, Claude Code's own record agrees: its transcript's last word on Remote
 * Control is "off" (it writes that within a moment), or there is no transcript to ask (the screen's word stands).
 */
async function transcriptSaysOff(rec, deps) {
  const read = () => (deps.inTranscript ?? remoteControlInTranscript)(rec, deps);
  for (let i = 0; i < (deps.confirmTries ?? 15); i++) {
    const said = read();
    if (said !== "on") return true;
    await new Promise((r) => setTimeout(r, deps.confirmPollMs ?? 200));
  }
  return read() !== "on";
}

/** Still to do: the session done, and its turn-off still pending (unsettle drops it). */
const stillPending = (rec) => Boolean(rec) && isSessionDone(rec) && rec.claude?.remoteControlOff?.state === "pending";

async function turnOff(threadId, deps, log) {
  const rec = findSession(threadId, deps);
  const off = rec?.claude?.remoteControlOff;
  // Reactivated, or done, while it waited for the lock.
  if (!stillPending(rec)) return null;
  const record = (value) => {
    // Reactivated while this ran: what it did is logged, nothing is written over the reactivation.
    if (!stillPending(findSession(threadId, deps))) {
      log("claude-rc-off-reactivated", { threadId, state: value.state, reason: value.reason ?? null });
      return null;
    }
    setOff(threadId, value, deps);
    log("claude-rc-off", { threadId, state: value.state, reason: value.reason ?? null });
    return { threadId, state: value.state, reason: value.reason ?? null };
  };
  if (!wantsRemoteControlOff(rec, deps)) return record({ state: "off", reason: "not-on" });
  const list = deps.listAgents ?? listAgents;
  const agent = findAgent(await list(), { sessionId: rec.sessionId });
  if (!agent?.id) return record({ state: "failed", reason: "session-gone" });
  const activity = agentActivity(agent);
  // A turn running, or the session waiting on the user: left pending, looked at again later.
  if (activity === "busy" || activity === "waiting") return null;
  // The registry still says a turn may run, but Claude Code says it doesn't: an end no hook reported (an interrupt
  // runs no Stop hook, and settled sessions aren't reconciled). Gone ahead with once that has lasted STALE_BUSY_MS,
  // so a hook still on its way says it first; the attach checks the screen for a running turn anyway.
  const nowMs = deps.now ? deps.now() : Date.now();
  if (mayRun(rec) && !(nowMs - Date.parse(rec.stateAt ?? "") >= STALE_BUSY_MS)) return null;
  // Reactivated while Claude Code was asked: not attached to.
  if (!stillPending(findSession(threadId, deps))) return null;
  const wasStopped = activity === "stopped";
  const got = await (deps.disconnect ?? disconnectRemoteControl)(agent.id, { log });
  if (wasStopped && got.state !== "busy" && stillPending(findSession(threadId, deps))) {
    // The attach started it again: stopped as it was, unless a turn runs in it now (started meanwhile, from claude.ai
    // say), which is never cut off, or it was reactivated meanwhile (someone may be opening it). Best effort: its
    // Remote Control is off either way.
    const now = findAgent(await (deps.freshAgents ?? list)().catch(() => []), { sessionId: rec.sessionId });
    // Asked again after that lookup: reactivated while Claude Code answered, it is left running.
    if (agentActivity(now) === "idle" && stillPending(findSession(threadId, deps))) {
      const res = await (deps.run ?? runClaude)(["stop", agent.id], {}).catch((e) => ({ code: null, stderr: e?.message }));
      if (res?.code !== 0) log("claude-rc-off-restop-failed", { threadId, agentId: agent.id });
    } else if (agentActivity(now) !== "stopped") log("claude-rc-off-restop-skipped", { threadId, agentId: agent.id, activity: agentActivity(now) });
  }
  if (got.state === "busy") return null;
  if (got.reason === "unsupported-platform") return record({ state: "failed", reason: got.reason });
  if (got.state === "off" && got.wasOn && !(await transcriptSaysOff(rec, deps))) {
    // The screen said disconnected, but Claude Code's own record doesn't (an old answer still on screen, say).
    got.state = "failed";
    got.reason = "not-confirmed-transcript";
  }
  if (got.state === "off") return record({ state: "off", reason: got.reason, ...(got.url ? { url: got.url } : {}) });
  const attempts = (off.attempts ?? 0) + 1;
  if (attempts >= RC_OFF_ATTEMPTS) return record({ state: "failed", reason: got.reason, attempts });
  if (!stillPending(findSession(threadId, deps))) return null;
  const nextAt = new Date((deps.now ? deps.now() : Date.now()) + RC_OFF_RETRY_MS * attempts).toISOString();
  setOff(threadId, { state: "pending", reason: got.reason, attempts, nextAt }, deps);
  log("claude-rc-off-retry", { threadId, reason: got.reason, attempts });
  return { threadId, state: "pending", reason: got.reason };
}
