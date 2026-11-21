// Over 400 lines: each command on a thread is a short exchange over its own daemon connection, sharing the
// connection, sent-log and registry helpers at the top; split by command they would each need those again.
import { realpathSync } from "node:fs";
import path from "node:path";
import { nextSentPromptId } from "../../sessions/session-feed.js";
import { writeHookEvent } from "../../sessions/hook-events.js";
import { recordSentMessage } from "../../state/sent-log.js";
import { findSession, recordSession, sessionSummary, updateSessions } from "../../state/session-registry.js";
import { assertBotMaySendInto } from "../../state/thread-access.js";
import { parseTimeoutSec, sleep, withTimeout } from "../../timeouts.js";
import { connectDaemon, resumeCommand } from "./daemon.js";
import { threadSandbox, turnSettings } from "./sandbox.js";
import { BACKEND, isAskRequest, lastAgentMessage } from "./feed.js";
import { sessionOf, threadIdOf } from "./ids.js";
import { reactivateLocked } from "./settle.js";
import { archiveOwed, releaseOnConn, resumeThread, setReleaseAfterTurn, withArchiveLock } from "./writer.js";

/**
 * The codex backend's commands on a thread, each over its own connection to the daemon (daemon.js): `launch`
 * (thread/start, then the first turn), `send` (a new turn, or steered into the running one), `--wait`, `interrupt`,
 * `stop`, `compact`, `approve` and `model`. Each turn the bot starts carries the thread's sandbox, approval policy,
 * model and effort (sandbox.js; a client's own config doesn't reach the daemon) and the bot's sent-prompt id as its
 * `clientUserMessageId`, recorded in the bot's sent log before it goes, so the watcher (feed.js) tells it from the
 * user's. The thread's model, effort and runtime mode are kept in its registry record (`codex.model`, `codex.effort`,
 * `codex.runtimeMode`).
 * A command that needs the thread loaded is refused with code `session-in-use` while another app (the ChatGPT app)
 * has it (writer.js); `stop` lets the daemon go of it, so the user can continue it there.
 */

/** How long `--wait` gives the watcher, after the daemon says a turn ended, to record it (for its run id). */
export const WAIT_SETTLE_MS = 5_000;
/** How long `approve` waits for the daemon to ask this connection the pending approval again. */
export const ASK_REPLAY_MS = 5_000;
export const DECISIONS = Object.freeze(["accept", "acceptForSession", "decline", "cancel"]);
/** The asks `approve` answers with `{ decision }`: a command, file or permission approval (not a question or form). */
const DECISION_ASK_RE = /requestApproval$|Approval$/;

/** The decisions a request offers (`availableDecisions`: names, or `{ <name>: … }` for one that takes more), or null. */
function offeredDecisions(params) {
  const list = params?.availableDecisions;
  if (!Array.isArray(list)) return null;
  return list.map((d) => (typeof d === "string" ? d : d && typeof d === "object" ? Object.keys(d)[0] : null)).filter(Boolean);
}

const fail = (message, code) => {
  const err = new Error(message);
  if (code) err.code = code;
  return err;
};

const real = (p) => {
  try {
    return realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
};


/**
 * Check that every attachment with a known type is an image (Codex accepts images only).
 * URL attachments whose Content-Type cannot be known without downloading (`unverifiedType`) are returned as warnings
 * during `--dry-run` rather than guessed from the initial URL path.
 */
export function validateCodexAttachments(attachments = []) {
  const other = attachments.filter((a) => !a.unverifiedType && a.type !== "image");
  if (other.length) {
    throw new Error(`The codex backend attaches images only (PNG, JPEG, GIF, WebP): ${other.map((a) => a.name).join(", ")} can't be sent; put the file in the worktree and name it in the prompt instead.`);
  }
  const unverified = attachments.filter((a) => a.unverifiedType);
  return unverified.map(
    (a) => `URL attachment "${a.source ?? a.name}" content type is unverified during --dry-run (the codex backend accepts images only: PNG, JPEG, GIF, WebP).`,
  );
}

/** The turn's input: the text, and each image attachment as a local image (Codex reads it from disk). */
export function turnInput(text, attachments = []) {
  validateCodexAttachments(attachments);
  return [{ type: "text", text, text_elements: [] }, ...attachments.map((a) => ({ type: "localImage", path: path.resolve(a.path) }))];
}

/** The thread's model, effort and runtime mode (registry record; sandbox.js). */
export function settingsOf(rec) {
  return { model: rec.codex?.model ?? null, effort: rec.codex?.effort ?? null, runtimeMode: rec.codex?.runtimeMode ?? null };
}

function saveSettings(threadId, patch, deps = {}) {
  updateSessions((sessions) => {
    const rec = sessions[threadId];
    if (rec) rec.codex = { ...(rec.codex ?? {}), ...patch };
  }, deps);
}

/**
 * A turn the bot started or steered: the session is busy, so the watcher follows it live from now on (it follows
 * a session only while a turn may run in it, live.js); its events move it on.
 */
export function markBusy(threadId, deps = {}) {
  updateSessions((sessions, nowIso) => {
    const rec = sessions[threadId];
    if (!rec) return;
    // In use again: a `stop` archived it (done), and the watcher brings it back to its active threads; one the
    // watcher took for deleted (live.js) is there after all.
    delete rec.archivedAt;
    delete rec.goneAt;
    if (rec.state !== "busy" && rec.state !== "waiting-approval") {
      rec.state = "busy";
      rec.stateAt = nowIso;
    }
  }, deps);
}

async function withConn(deps, fn, listeners = {}) {
  const conn = await (deps.connect ?? connectDaemon)({ ...(deps.connectOpts ?? {}), ...listeners });
  try {
    return await fn(conn);
  } finally {
    conn.close();
  }
}

/** The daemon connection a wait was following closed: the wait can't see the turn end any more. */
function connClosed(threadId, reason) {
  const err = new Error(`The Codex app-server connection closed while waiting on thread ${threadId} (${reason ?? "closed"})`);
  err.code = "codex-unreachable";
  return err;
}

/** The thread's turn still running (its newest, `inProgress`), or null. */
async function activeTurn(conn, sessionId) {
  const page = await conn.request("thread/turns/list", { threadId: sessionId, limit: 1, sortDirection: "desc", itemsView: "notLoaded" });
  const turn = page?.data?.[0];
  return turn?.status === "inProgress" ? turn : null;
}

/**
 * `launch`: a new thread in the worktree, its first turn started with the prompt.
 * @param {{ bot?: string }} session
 * @param {{ title: string, modelSelection: { model: string, effort?: string }, runtimeMode?: string,
 *   workspace: { type: string, path?: string, branch?: string }, prompt: string, attachments?: object[] }} spec
 */
export async function launchThread(session, spec, deps = {}) {
  const { title, modelSelection, runtimeMode, workspace, prompt, attachments = [], dryRun = false, workspaceResolved = true } = spec;
  if (dryRun) {
    const problems = [];
    if (workspaceResolved && (workspace?.type !== "worktree" || !workspace.path)) {
      problems.push({
        check: "worktree",
        error: "The codex backend runs each thread in a worktree: launch with --worktree --repo-path <repo> (grokbot-dispatcher prepares one) or --worktree --worktree-path <path> --branch <name>.",
        fix: "Add --worktree with --repo-path <repo> (or --worktree-path <path> --branch <name>).",
      });
    }
    if (!session.bot) {
      problems.push({ check: "required", error: "launch needs --bot", fix: "Pass --bot <agent id>." });
    }
    let attachmentWarnings = [];
    try {
      attachmentWarnings = validateCodexAttachments(attachments);
    } catch (e) {
      problems.push({ check: "attachments", error: e.message, fix: "Attach images only (PNG, JPEG, GIF, WebP), or put other files in the worktree and name them in the prompt." });
    }
    if (problems.length) throw Object.assign(new Error(problems.map((p) => p.error).join("\n")), { problems });
    const worktree = workspace?.path ? real(workspace.path) : null;
    return {
      dryRun: true,
      projectId: null,
      projectTitle: null,
      workspaceStrategy: worktree ? { type: "existing_worktree", worktreePath: worktree, branch: workspace.branch ?? null } : null,
      branch: workspace?.branch ?? null,
      runtimeMode: runtimeMode ?? null,
      ...(attachmentWarnings.length ? { warnings: attachmentWarnings } : {}),
    };
  }
  if (workspace?.type !== "worktree" || !workspace.path) {
    throw new Error("The codex backend runs each thread in a worktree: launch with --worktree --repo-path <repo> (grokbot-dispatcher prepares one) or --worktree --worktree-path <path> --branch <name>.");
  }
  if (!session.bot) throw new Error("launch needs --bot");
  const worktree = real(workspace.path);
  const input = turnInput(prompt, attachments);
  const model = modelSelection?.model ?? null;
  const effort = modelSelection?.effort ?? null;
  return withConn(deps, async (conn) => {
    const started = await conn.request("thread/start", {
      cwd: worktree,
      ...(model ? { model } : {}),
      ...threadSandbox(runtimeMode),
      ephemeral: false,
    });
    const sessionId = started?.thread?.id;
    if (typeof sessionId !== "string" || !sessionId) throw new Error("Codex started a thread but did not say its id");
    const threadId = threadIdOf(sessionId);
    const openCommand = resumeCommand(sessionId, { worktree });
    // Under the session's lock (as a send): no settle's archive lands before the first turn has started.
    const messageId = await withArchiveLock(threadId, async () => {
      // Before the first turn, so the watcher follows the session from its first event.
      recordSession({ bot: session.bot, backend: BACKEND, threadId, sessionId, name: title, worktree, branch: workspace.branch, open: openCommand, state: "busy" }, deps);
      saveSettings(threadId, { model, effort, runtimeMode: runtimeMode ?? null }, deps);
      await conn.request("thread/name/set", { threadId: sessionId, name: title }).catch(() => {});
      const messageId = nextSentPromptId(session.bot, threadId, prompt, deps);
      recordSentMessage(session.bot, threadId, messageId, deps);
      sentNow(threadId, messageId, null, Date.now());
      try {
        await conn.request("turn/start", { threadId: sessionId, clientUserMessageId: messageId, input, ...turnSettings({ model, effort, runtimeMode }) });
      } catch (e) {
        if (e?.outcomeUnknown) {
          // The turn may have started: the watcher keeps following the session.
          e.message = `${e.message} (Codex thread ${sessionId} was created; its first turn may have started: look before launching again, with: ${openCommand})`;
          throw e;
        }
        // Refused: nothing runs on it, so the watcher has nothing to follow.
        updateSessions((sessions, nowIso) => {
          if (sessions[threadId]) Object.assign(sessions[threadId], { state: "stopped", stateAt: nowIso });
        }, deps);
        e.message = `${e.message} (Codex thread ${sessionId} was created but its first turn did not start; open it with: ${openCommand})`;
        throw e;
      }
      return messageId;
    });
    return {
      threadId,
      resumed: false,
      attachments,
      projectId: null,
      projectTitle: null,
      workspaceStrategy: { type: "existing_worktree", worktreePath: worktree, branch: workspace.branch ?? null },
      branch: workspace.branch ?? null,
      messageId,
      runtimeMode: runtimeMode ?? null,
      session: sessionSummary(findSession(threadId, deps)),
    };
  });
}

/** Where each message this process sent landed (`turns.landing` reads it back). */
const landings = new Map();
/**
 * The last prompt this process sent into each thread: its id, when, and the session's prompts known then (`--wait`
 * waits until the watcher has seen it). The watcher numbers a prompt by the session's own count, so after a send the
 * daemon refused (its id recorded, the prompt never seen) the same words come back one lower: a prompt of the same
 * text counts too, if the session didn't have it when the send went out and it came after.
 */
const lastSent = new Map();
/** Prompt times are the daemon's, on this machine: a little slack for its clock against ours. */
const PROMPT_AT_SLACK_MS = 2_000;
const digestOf = (id) => String(id ?? "").replace(/#\d+$/, "");
/** `atMs`: taken before the request went, so a slow answer never makes the prompt look older than the send. */
const sentNow = (threadId, messageId, rec, atMs) => lastSent.set(threadId, { id: messageId, atMs, known: new Set((rec?.activity?.prompts ?? []).map((p) => p.id)) });
/** Whether the session's prompts show the one this process sent last (see lastSent). */
function sawPrompt(activity, expect) {
  if (!expect) return true;
  return (activity?.prompts ?? []).some(
    (p) => p.id === expect.id || (digestOf(p.id) === digestOf(expect.id) && !expect.known.has(p.id) && Date.parse(p.at ?? "") >= expect.atMs - PROMPT_AT_SLACK_MS),
  );
}

/**
 * `send`: a new turn, or (while one runs) the message steered into it. A settled session is reactivated first
 * (settle.js: its thread unarchived in the app, which the daemon needs to load it), as a send unsettles a T3 thread.
 */
export async function sendPrompt(session, threadId, text, { attachments = [], beforeDispatch } = {}, deps = {}) {
  const known = sessionOf(threadId, deps);
  const bot = session.bot ?? known.bot;
  const input = turnInput(text, attachments);
  // Under the session's lock: no archive (a settle's, the watcher's) lands between the resume and the turn's start.
  return withArchiveLock(threadId, () => withConn(deps, async (conn) => {
    const rec = sessionOf(threadId, deps);
    // Before the thread is loaded again: a takeover meanwhile let the daemon go of it for the user's app (never forced).
    assertBotMaySendInto(threadId);
    const reactivated = rec.settledAt != null ? await reactivateLocked(conn, rec, deps) : null;
    if (reactivated) assertBotMaySendInto(threadId);
    await resumeThread(conn, rec, "nothing was sent");
    const running = await activeTurn(conn, rec.sessionId);
    const messageId = nextSentPromptId(bot, threadId, text, deps);
    if (beforeDispatch) beforeDispatch(messageId);
    else recordSentMessage(bot, threadId, messageId, deps);
    const sentAt = (deps.now ?? Date.now)();
    try {
      if (running) {
        await conn.request("turn/steer", { threadId: rec.sessionId, clientUserMessageId: messageId, input, expectedTurnId: running.id });
      } else {
        await conn.request("turn/start", { threadId: rec.sessionId, clientUserMessageId: messageId, input, ...turnSettings(settingsOf(rec)) });
      }
    } catch (e) {
      // It may have started: followed as if it had (the watcher's events say what happened).
      if (e?.outcomeUnknown) markBusy(threadId, deps);
      throw e;
    }
    markBusy(threadId, deps);
    landings.set(messageId, running ? "steered" : "started");
    sentNow(threadId, messageId, rec, sentAt);
    return {
      messageId,
      queued: false,
      followUpMode: running ? "steer" : "start",
      dispatchMode: running ? "steer_active" : "start_immediately",
      ...(reactivated ? { reactivated: true } : {}),
    };
  }));
}

/** Where a message this process sent landed: `started`, `steered`, or `unknown` (sent elsewhere). */
export function landingOf(messageId) {
  return { landed: landings.get(messageId) ?? "unknown" };
}

/** One line, cut to 400 characters (the `--wait` summary's last message). */
function shortText(text) {
  const s = text ? String(text).replace(/\s+/g, " ").trim() : "";
  if (!s) return null;
  return s.length > 400 ? `${s.slice(0, 399)}…` : s;
}

/**
 * The `--wait` summary: from the session's registry record (its run ids are the watcher's), or, when the watcher
 * hasn't recorded the turn, from the daemon's turn (`daemonTurn`; no run id then).
 */
function turnSummary(rec, daemonTurn) {
  const a = rec?.activity ?? {};
  const pendingApproval = a.approval ? { id: a.approval.id, kind: a.approval.kind, type: "approval" } : null;
  if (daemonTurn !== undefined) {
    const running = daemonTurn?.status === "inProgress";
    return {
      state: running ? "running" : "idle",
      lastRunStatus: running ? "running" : (daemonTurn?.status ?? null),
      lastRunId: null,
      activeRunId: null,
      running,
      lastAssistantMessage: shortText(lastAgentMessage(daemonTurn?.items)),
      pendingApproval,
    };
  }
  const runId = a.turn > 0 ? `${rec.threadId}:turn:${a.turn}` : null;
  const running = a.runStatus === "running";
  return {
    state: running ? "running" : "idle",
    lastRunStatus: a.runStatus ?? null,
    lastRunId: runId,
    activeRunId: running ? runId : null,
    running,
    lastAssistantMessage: shortText(a.messages?.at(-1)?.text),
    pendingApproval,
  };
}

/**
 * `--wait`: until the thread's turn ends or asks for an approval (the daemon says so on this connection), then the
 * turn as the watcher recorded it: given up to WAIT_SETTLE_MS to record it, and to have seen the prompt this
 * process sent last, so the run is the one the bot started and its id is the watcher's.
 */
export async function waitForTurn(_session, threadId, { timeoutSec = 600 } = {}, deps = {}) {
  const rec = sessionOf(threadId, deps);
  const expect = lastSent.get(threadId);
  let settle;
  const ended = new Promise((resolve) => {
    settle = resolve;
  });
  const onNotification = (method, params) => {
    if (params?.threadId !== rec.sessionId) return;
    if (method === "turn/completed") settle({ turn: params.turn });
    if (method === "thread/status/changed" && params.status?.type === "idle") settle({});
  };
  const onRequest = ({ params }) => {
    if (params?.threadId === rec.sessionId) settle({ asked: true });
  };
  // A dropped connection ends the wait at once, not at its timeout (settled, not rejected: nothing may await it yet).
  const onClose = (reason) => settle({ closed: reason ?? "closed" });
  return withConn(
    deps,
    async (conn) => {
      // Followed (and so loaded) only while a turn runs: an idle thread is left where it is.
      const read = await conn.request("thread/read", { threadId: rec.sessionId, includeTurns: false });
      if (read?.thread?.status?.type === "active") {
        const resumed = await resumeThread(conn, rec, "its turn can't be followed");
        if (resumed?.thread?.status?.type !== "active") settle({});
      } else {
        settle({});
      }
      const got = await withTimeout(ended, timeoutSec * 1000, `Timed out after ${timeoutSec}s waiting for thread ${threadId} turn to finish (state: running)`);
      if (got.closed) throw connClosed(threadId, got.closed);
      const deadline = Date.now() + (deps.settleMs ?? WAIT_SETTLE_MS);
      for (;;) {
        const now = findSession(threadId, deps) ?? rec;
        const a = now.activity ?? {};
        const seen = sawPrompt(a, expect);
        if (seen && ((got.asked && a.approval) || (!got.asked && a.runStatus !== "running"))) return turnSummary(now);
        if (Date.now() >= deadline) {
          if (got.turn) return turnSummary(now, got.turn);
          const page = await conn.request("thread/turns/list", { threadId: rec.sessionId, limit: 1, sortDirection: "desc", itemsView: "summary" });
          return turnSummary(now, page?.data?.[0] ?? null);
        }
        await sleep(200);
      }
    },
    { onNotification, onRequest, onClose },
  );
}

/** `interrupt`: stop the running turn (the thread stays usable). */
export async function interruptTurn(_session, threadId, deps = {}) {
  const rec = sessionOf(threadId, deps);
  return withConn(deps, async (conn) => {
    // A thread with a turn running is loaded; one that isn't has nothing to interrupt.
    const running = await activeTurn(conn, rec.sessionId);
    if (!running) throw new Error(`Thread ${threadId} has no running turn to interrupt`);
    await conn.request("turn/interrupt", { threadId: rec.sessionId, turnId: running.id });
    return { interrupted: true, turnId: running.id };
  });
}

/**
 * Mark the session stopped at once, so a catch-up the watcher has under way reports nothing more into it (feed.js
 * report), and archived: done, so the watcher moves it to its Settled section (no idle reminder a day later). The
 * bot's next send takes the archive mark off (markBusy).
 */
function markStopped(threadId, deps) {
  updateSessions((sessions, nowIso) => {
    const now = sessions[threadId];
    if (!now) return;
    now.archivedAt ??= nowIso;
    if (now.state !== "stopped") Object.assign(now, { state: "stopped", stateAt: nowIso });
  }, deps);
}

/** How long `stop` waits for an interrupted turn to end before it lets the daemon go of the thread. */
export const STOP_RELEASE_WAIT_MS = 5_000;

/**
 * `stop`: interrupt any running turn and let the daemon go of the thread (writer.js), so the user can open it in
 * the ChatGPT app straight away; this backend stops following it until the bot sends into it again. The Codex
 * thread stays: `codex resume` opens it, and `send` starts a turn on it. Letting go is best effort: a thread kept
 * (`released: false`) is let go of by the daemon 30 minutes after its last client leaves.
 */
export async function stopSession(_session, threadId, deps = {}) {
  const rec = sessionOf(threadId, deps);
  const { interrupted, released, out, releaseError } = await withConn(deps, async (conn) => {
    const running = await activeTurn(conn, rec.sessionId);
    if (running) await conn.request("turn/interrupt", { threadId: rec.sessionId, turnId: running.id });
    // Stopped before it is let go of: a watcher loading the thread meanwhile sees that once its load lands, and
    // lets go of it again (live.js subscribe), instead of keeping it loaded after this release.
    markStopped(threadId, deps);
    await conn.request("thread/unsubscribe", { threadId: rec.sessionId }).catch(() => {});
    let out = { released: false };
    const deadline = Date.now() + (deps.stopReleaseWaitMs ?? STOP_RELEASE_WAIT_MS);
    for (;;) {
      // Best effort, except a thread left archived: that is said (the user unarchives it in the app). The session's
      // lock is waited for only until the deadline (a send holding it is let be).
      const lockWaitMs = Math.max(0, deadline - Date.now());
      out = await releaseOnConn(conn, rec.sessionId, { deps, lockWaitMs }).catch((e) => ({ released: false, ...(e?.archived ? { error: e.message } : {}) }));
      if (out.reason !== "turn-running" || Date.now() >= deadline) break;
      await sleep(250);
    }
    return { interrupted: running?.id ?? null, released: out.released, out, releaseError: out.error ?? null };
  });
  // A settled session's archive not done here (another app holds it, the lock was busy) is left for the watcher.
  setReleaseAfterTurn(threadId, archiveOwed(threadId, out, deps), deps);
  writeHookEvent({ backend: BACKEND, event: "session-ended", sessionId: rec.sessionId }, deps);
  return { stopped: true, released, ...(releaseError ? { releaseError } : {}), ...(interrupted ? { interruptedTurnId: interrupted } : {}) };
}

/** `compact`: Codex's own compaction of the thread's context (`thread/compact/start`); with `wait`, until it is done. */
export async function compactThread(_session, threadId, { wait = false, timeoutRaw } = {}, deps = {}) {
  const rec = sessionOf(threadId, deps);
  const timeoutSec = wait ? parseTimeoutSec(timeoutRaw, 300) : 0;
  let done;
  const compacted = new Promise((resolve) => {
    done = resolve;
  });
  const onNotification = (method, params) => {
    if (params?.threadId !== rec.sessionId) return;
    if (method === "thread/compacted" || (method === "item/completed" && params.item?.type === "contextCompaction")) done(true);
  };
  const onClose = (reason) => done({ closed: reason ?? "closed" });
  return withConn(
    deps,
    async (conn) => {
      // Under the session's lock (as a send): no settle's archive lands between the resume and the compaction's start.
      await withArchiveLock(threadId, async () => {
        // As a send: before the thread is loaded again for a user who took it over meanwhile.
        assertBotMaySendInto(threadId, { command: "compact" });
        await resumeThread(conn, rec, "it was not compacted");
        if (await activeTurn(conn, rec.sessionId)) throw new Error(`Thread ${threadId} has a running turn: compact it once the turn has ended`);
        await conn.request("thread/compact/start", { threadId: rec.sessionId });
      });
      if (!wait) return { ok: true, threadId, started: true };
      const got = await withTimeout(compacted, timeoutSec * 1000, `Timed out after ${timeoutSec}s waiting for thread ${threadId} to compact`);
      if (got?.closed) throw connClosed(threadId, got.closed);
      return { ok: true, threadId, started: true, compacted: true };
    },
    { onNotification, onClose },
  );
}

/**
 * `approve`: answer the session's pending approval. Every client of the daemon is asked it; this connection is
 * asked again when it subscribes, and answers that.
 */
export async function approveRequest(_session, { threadId, requestId, decision, all = false }, deps = {}) {
  const rec = sessionOf(threadId, deps);
  if (!DECISIONS.includes(decision)) throw new Error(`--decision is one of ${DECISIONS.join(", ")}`);
  const pending = rec.activity?.approval;
  if (!pending) throw fail(`Thread ${threadId} has no pending approval (it may have been answered already)`, "already-answered");
  if (requestId && requestId !== pending.id) throw fail(`Request ${requestId} is not the pending approval of thread ${threadId} (that is ${pending.id})`, "already-answered");
  let asked;
  const got = new Promise((resolve) => {
    asked = resolve;
  });
  // Every ask the feed reported as an approval: one approve can't answer is refused below, not taken for answered.
  const onRequest = (req) => {
    if (req.params?.threadId === rec.sessionId && isAskRequest(req.method)) asked(req);
  };
  return withConn(
    deps,
    async (conn) => {
      // As a send: not loaded again, nor answered, for a user who took the thread over meanwhile (never forced).
      await withArchiveLock(threadId, () => {
        assertBotMaySendInto(threadId, { command: "approve" });
        return resumeThread(conn, rec, "the approval was not answered");
      });
      const req = await withTimeout(got, deps.askReplayMs ?? ASK_REPLAY_MS, "no approval asked").catch(() => null);
      if (!req) throw fail(`Codex has no approval waiting on thread ${threadId} (it may have been answered already)`, "already-answered");
      if (!DECISION_ASK_RE.test(req.method)) {
        throw fail(`Thread ${threadId} is asking for input (${req.method}), not for an approval: the user answers it in the session. Nothing was sent.`);
      }
      const offered = offeredDecisions(req.params);
      if (offered && !offered.includes(decision)) {
        throw fail(`Codex offers ${offered.join(", ")} for this approval, not ${decision}. Nothing was sent.`);
      }
      assertBotMaySendInto(threadId, { command: "approve" });
      conn.respond(req.id, { decision });
      // Codex asks one approval at a time: `--all` answers the one pending; a next one asks (and wakes) on its own.
      if (all) return { requestId: pending.id, requestIds: [pending.id], decision, note: "Codex asks one approval at a time: this answered the one pending" };
      return { requestId: pending.id, decision };
    },
    { onRequest },
  );
}

/** `model`: the thread's model and effort for its next turns. */
export function setModel(_session, { threadId, modelSelection }, deps = {}) {
  sessionOf(threadId, deps);
  const patch = { model: modelSelection?.model ?? null, effort: modelSelection?.effort ?? null };
  saveSettings(threadId, patch, deps);
  return { model: patch.model, ...(patch.effort ? { effort: patch.effort } : {}), appliesFrom: "next turn" };
}
