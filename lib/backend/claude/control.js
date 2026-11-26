// Over 400 lines: launch, send, stop, wait and compact each drive one Claude Code session through the same CLI runner,
// its error mapping (codedError, cliFailure) and the session registry; split by command, each would need those again.
import { FALLBACK_RUNTIME_MODE } from "../default.js";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { expandHome, sessionSendLockFile } from "../../paths.js";
import { withFileLockAsync } from "../../json-store.js";
import { isPidAlive } from "../../process-util.js";
import { promptDigest, writeHookEvent } from "../../sessions/hook-events.js";
import { nextSentPromptId } from "../../sessions/session-feed.js";
import { markSession, markSessionArchived, recordSession, updateSessions } from "../../state/session-registry.js";
import { clearRemoteControlOff } from "./rc-settle.js";
import { forgetSentMessage, recordSentMessage } from "../../state/sent-log.js";
import { claudeRemoteControlEnabled } from "../../state/settings.js";
import { assertBotMaySendInto } from "../../state/thread-access.js";
import { parseTimeoutSec, sleep } from "../../timeouts.js";
import { agentActivity, findAgent, listAgents, waitsOnPermission } from "./agents.js";
import { cliSays, isTrustRefusal, parseBackgrounded, runClaude } from "./cli.js";
import { sessionSettings } from "./settings.js";
import { BACKEND, sessionOf, threadIdFor } from "./sessions.js";
import { readTranscript } from "./transcript.js";

/**
 * Starting and driving a bot's Claude Code background session, only through the CLI's documented commands:
 * - launch: `claude --bg --name <bot-task> --model <m> [--effort <e>] --permission-mode <mode> --settings <hooks>
 *   [--remote-control] -- <prompt>` in the worktree; the session is then listed by `claude agents` and opened
 *   with `claude attach <id>`. `--remote-control` on this launch always turns it on; otherwise the Remote Control
 *   opt-in setting (`settings.json`'s `claude.remoteControl`, off by default, lib/state/settings.js, toggled on
 *   the setup page) decides.
 * - a follow-up: refused while a turn runs or the session waits on the user (Claude Code can't queue one from
 *   outside); a stopped session is woken with `claude --resume <session id> --bg -- <prompt>` (no other flag:
 *   any flag makes a copy, and the session keeps its saved model, permission mode and hooks); a live, idle one
 *   is first stopped (`claude stop <id>`) and then woken the same way.
 * - stop (and interrupt: there is no documented mid-turn interrupt): `claude stop <id>`; the conversation is kept.
 * Approvals are never answered here: the session waits for the user, who answers in the attached session.
 */

/**
 * `launch`'s runtime mode -> Claude Code's permission mode: full access (the default) asks nothing (`bypassPermissions`);
 * the narrower modes accept file edits and ask for the rest, or ask for everything.
 */
export const PERMISSION_MODES = Object.freeze({
  "full-access": "bypassPermissions",
  auto: "acceptEdits",
  "auto-accept-edits": "acceptEdits",
  "approval-required": "default",
});
const EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
/** How long the CLI may take to list a session it just started, or to let a stopped one's process go. */
const SETTLE_MS = 20_000;
const POLL_MS = 500;
/**
 * After a stopped session's process is gone, this long before it is woken: `claude agents` drops the pid about a
 * second before the process exits, and the CLI starts a copy of a session it still finds running.
 */
const AFTER_EXIT_MS = 1_000;
/** A session name: what `claude agents` shows and `claude attach` also takes. */
const NAME_MAX = 60;
/** Windows' command-line limit (CreateProcess), less room for the rest of the arguments. */
const WIN_PROMPT_MAX = 28_000;


function codedError(message, code, extra = {}) {
  const err = new Error(message);
  if (code) err.code = code;
  Object.assign(err, extra);
  return err;
}

/** The session's name from the thread's title (`CoreBot · Fix tests` -> `CoreBot-fix-tests`). */
export function sessionName(title) {
  const [bot, ...rest] = String(title ?? "").split(" · ");
  const slug = (s) => s.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
  const task = slug(rest.join(" ")).toLowerCase();
  return [slug(bot), task].filter(Boolean).join("-").slice(0, NAME_MAX) || "grokbot-session";
}

function refuseAttachments(attachments) {
  if (attachments?.length) {
    throw codedError("A Claude Code session takes no attachments from grokbot-dispatcher: put the files in the worktree and name them in the prompt", "unsupported-capability");
  }
}

function checkPromptSize(text) {
  if (process.platform === "win32" && String(text).length > WIN_PROMPT_MAX) {
    throw new Error(`The prompt is longer than Windows lets a command line be (${WIN_PROMPT_MAX} characters for the prompt): shorten it, or put the details in a file in the worktree and name it in the prompt`);
  }
}

/** A refusal from the CLI as an error: workspace trust gets its code and the one thing the user must do. */
function cliFailure(what, res, cwd) {
  if (isTrustRefusal(`${res.stderr}\n${res.stdout}`)) {
    return codedError(
      `Claude Code may not start a session in ${cwd}: its workspace was never trusted. ${cliSays(res)}`,
      "workspace-not-trusted",
      { hint: `Run \`claude\` once in ${cwd} (or the repository it belongs to) and choose "Yes, I trust this folder"; trust covers the repository and all its worktrees. Then run the command again.` },
    );
  }
  if (res.timedOut) return new Error(`${what} timed out`);
  return new Error(`${what} failed (exit ${res.code}): ${cliSays(res)}`);
}

/** Wait until Claude Code lists the session as `test` says, or SETTLE_MS pass; the last entry seen (or null). */
async function waitForAgent(match, test, deps) {
  const list = deps.listAgents ?? listAgents;
  const deadline = Date.now() + (deps.settleMs ?? SETTLE_MS);
  let agent = null;
  for (;;) {
    agent = findAgent(await list(), match);
    if (test(agent) || Date.now() >= deadline) return agent;
    await sleep(deps.pollMs ?? POLL_MS);
  }
}

/** The folder a launch runs in: the worktree, or (`--local`) the folder `--project` names. */
function launchFolder(workspace, project) {
  if (workspace?.type === "worktree") return workspace.path;
  if (workspace?.branch) {
    throw new Error("A Claude Code launch with --local takes no --branch: check the branch out first, or use --worktree --repo-path <repo> --branch <name>");
  }
  if (!project) throw new Error("A Claude Code launch needs --worktree (--repo-path <repo>, or --worktree-path <path> --branch <name>), or --local --project <folder>");
  const dir = path.resolve(expandHome(project));
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new Error(`--project ${dir} is not a folder`);
  return dir;
}

/**
 * Start a session (`turns.launch`).
 * @returns {Promise<object>} the launch result (lib/cli/commands/launch.js), with `session`: how to open it
 */
export async function launchSession(bot, spec, deps = {}) {
  const { title, modelSelection, runtimeMode, workspace, prompt, attachments, project, remoteControl: remoteControlFlag, dryRun = false, workspaceResolved = true, runtimeValid = true } = spec;
  // --remote-control on this launch wins; otherwise the opt-in setting (off by default) decides.
  const remoteControl = remoteControlFlag === true || (remoteControlFlag === undefined && (deps.claudeRemoteControlEnabled ?? claudeRemoteControlEnabled)());
  if (dryRun) {
    const problems = [];
    const check = (fn, kind, fix) => {
      try {
        return fn();
      } catch (e) {
        problems.push({ check: kind, error: e.message, fix, ...(e.code ? { code: e.code } : {}) });
        return null;
      }
    };
    check(() => refuseAttachments(attachments), "attachments", "Drop --attach and reference files inside the worktree in the prompt.");
    check(() => checkPromptSize(prompt), "prompt", `Shorten the prompt below ${WIN_PROMPT_MAX} characters or put details in a file in the worktree.`);
    const mode = runtimeValid
      ? check(() => {
          const m = PERMISSION_MODES[runtimeMode ?? FALLBACK_RUNTIME_MODE];
          if (!m) throw new Error(`A Claude Code session has no runtime mode "${runtimeMode}": use full-access (asks nothing), auto (accept file edits, ask for the rest) or approval-required (ask for everything)`);
          return m;
        }, "runtime", "Use --runtime full-access (with --allow-full-access), auto, auto-accept-edits, or approval-required.")
      : null;
    const cwd = workspaceResolved
      ? check(() => launchFolder(workspace, project), "worktree", "Pass --worktree --repo-path <repo> (or --worktree-path <path> --branch <name>), or --local --project <existing folder> without --branch.")
      : null;
    if (problems.length) throw Object.assign(new Error(problems.map((p) => p.error).join("\n")), { problems });
    const name = sessionName(title);
    return {
      dryRun: true,
      projectId: null,
      projectTitle: null,
      workspaceStrategy: cwd ? { type: workspace?.type === "worktree" ? "worktree" : "local", path: cwd } : null,
      branch: workspace?.branch ?? null,
      runtimeMode: runtimeMode ?? FALLBACK_RUNTIME_MODE,
      runtimeFrom: runtimeMode ? "flag" : "default",
      session: { name, ...(mode ? { permissionMode: mode } : {}), ...(remoteControl ? { remoteControl: true } : {}) },
    };
  }
  refuseAttachments(attachments);
  checkPromptSize(prompt);
  // No --runtime: today's default, `auto` (T3's settings are T3's own threads').
  const mode = PERMISSION_MODES[runtimeMode ?? FALLBACK_RUNTIME_MODE];
  if (!mode) throw new Error(`A Claude Code session has no runtime mode "${runtimeMode}": use full-access (asks nothing), auto (accept file edits, ask for the rest) or approval-required (ask for everything)`);
  const cwd = launchFolder(workspace, project);
  const name = sessionName(title);
  const run = deps.run ?? runClaude;
  const args = ["--bg", "--name", name, "--model", modelSelection.model];
  if (modelSelection.effort) args.push("--effort", modelSelection.effort);
  args.push("--permission-mode", mode, "--settings", JSON.stringify(sessionSettings({ backend: BACKEND })));
  if (remoteControl) args.push("--remote-control");
  args.push("--", prompt);
  const res = await run(args, { cwd });
  if (res.code !== 0 || res.timedOut) throw cliFailure("claude --bg", res, cwd);
  const { shortId } = parseBackgrounded(res.stdout);
  if (!shortId) throw new Error(`claude --bg printed no session id: ${cliSays(res)}`);
  const agent = await waitForAgent({ shortId }, (a) => Boolean(a?.sessionId), deps);
  if (!agent?.sessionId) {
    throw new Error(`Claude Code started background session ${shortId}, but claude agents doesn't list it yet, so grokbot-dispatcher can't track it: open it with claude attach ${shortId}, or stop it with claude stop ${shortId}`);
  }
  const threadId = threadIdFor(agent.sessionId);
  const messageId = promptDigest(prompt);
  const open = `claude attach ${shortId}`;
  // Before the session is in the registry, so its prompt hook can't be applied before the prompt is the bot's.
  recordSentMessage(bot, threadId, messageId);
  recordSession({ bot, backend: BACKEND, threadId, sessionId: agent.sessionId, name, worktree: cwd, branch: workspace?.branch ?? null, open, state: "busy" });
  // Launched with Remote Control or not: where a settle's note starts from (backend.js; the user may change it since).
  updateSessions((sessions) => {
    if (sessions[threadId]) sessions[threadId].claude = { ...(sessions[threadId].claude ?? {}), remoteControl };
  });
  return {
    threadId,
    resumed: false,
    attachments: [],
    projectId: null,
    projectTitle: null,
    workspaceStrategy: { type: workspace?.type === "worktree" ? "worktree" : "local", path: cwd },
    branch: workspace?.branch ?? null,
    messageId,
    session: { sessionId: agent.sessionId, id: shortId, name, open, list: "claude agents", ...(remoteControl ? { remoteControl: true } : {}) },
  };
}

/** The session's live entry in `claude agents`, or an error when Claude Code doesn't list it any more. */
async function liveEntry(rec, deps) {
  const agent = findAgent(await (deps.listAgents ?? listAgents)(), { sessionId: rec.sessionId });
  if (!agent?.id) throw new Error(`Claude Code no longer lists session ${rec.sessionId} (was it deleted with claude rm?)`);
  return agent;
}

/** `claude stop <id>`; true when it stopped a running process. */
async function stopAgent(agent, deps) {
  if (agentActivity(agent) === "stopped") return false;
  const res = await (deps.run ?? runClaude)(["stop", agent.id], {});
  if (res.code !== 0 || res.timedOut) throw cliFailure(`claude stop ${agent.id}`, res, agent.cwd ?? "");
  return true;
}

/** Prompts this process saw Claude Code take (`claude --resume --bg` answered): a follow-up always starts a turn. */
const startedHere = new Set();

/**
 * Where a prompt sent by this process landed: `started` once `claude --resume --bg` took it, else `unknown` (sent by
 * another process, or its send failed): nothing on disk says whether a lost one went in.
 */
export const promptLanding = (messageId) => ({ landed: startedHere.has(messageId) ? "started" : "unknown" });

/**
 * Send a prompt into the session (`turns.send`; `compact` sends `/compact` the same way). `beforeDispatch` gets the
 * prompt's sent-log id (lib/sessions/session-feed.js nextSentPromptId) before anything reaches the session.
 */
export async function sendPrompt(bot, threadId, text, { attachments, beforeDispatch, command = "send" } = {}, deps = {}) {
  sessionOf(threadId);
  refuseAttachments(attachments);
  checkPromptSize(text);
  // One send into a session at a time: each reserves its prompt's number (nextSentPromptId) from the sends before it,
  // and a send that fails takes its number back, so two at once could leave the one that got in with the wrong one.
  return withFileLockAsync(sessionSendLockFile(threadId), () => sendLocked(bot, threadId, text, beforeDispatch, { command }, deps));
}

async function sendLocked(bot, threadId, text, beforeDispatch, takeoverGuard, deps) {
  const rec = sessionOf(threadId);
  // The command checked this before the send waited for the lock; the user may have taken the session meanwhile. A
  // session the user has is never forced (--despite-takeover is for T3 threads): its process would be stopped.
  assertBotMaySendInto(threadId, takeoverGuard);
  if (rec.worktree && !existsSync(rec.worktree)) {
    throw new Error(`Session ${threadId}'s folder ${rec.worktree} is gone, so Claude Code can't resume it there: nothing was sent`);
  }
  const agent = await liveEntry(rec, deps);
  const activity = agentActivity(agent);
  if (activity === "busy") {
    throw codedError(`Session ${threadId} is running a turn, and Claude Code can't queue a follow-up from outside: wait for the turn to end (send --wait, or the watcher's wake), or stop it first`, "session-busy");
  }
  if (activity === "waiting") {
    throw codedError(
      `Session ${threadId} is waiting on the user (${agent.waitingFor ?? "input"}): only the user can answer that, in the session (${rec.open ?? `claude attach ${agent.id}`})`,
      "session-busy",
    );
  }
  // A live session can't be woken: `--resume --bg` would start a copy. Stop it first (the documented way), and wait
  // for its process to be gone, not only for the list to say so.
  const oldPid = agent.pid;
  // Again before the session's process is stopped: never stop it for a send the takeover will refuse.
  assertBotMaySendInto(threadId, takeoverGuard);
  const restarted = await stopAgent(agent, deps);
  if (restarted) {
    const alive = deps.isPidAlive ?? isPidAlive;
    const after = await waitForAgent({ sessionId: rec.sessionId }, (a) => agentActivity(a) === "stopped" && !alive(oldPid), deps);
    if (agentActivity(after) !== "stopped" || alive(oldPid)) throw new Error(`Session ${threadId} did not stop within ${(deps.settleMs ?? SETTLE_MS) / 1000}s, so the follow-up was not sent`);
    await sleep(deps.afterExitMs ?? AFTER_EXIT_MS);
  }
  const messageId = nextSentPromptId(bot, threadId, text);
  try {
    beforeDispatch?.(messageId);
  } catch (e) {
    // Taken over while the stop was waited out: refused all the same, and the user is told the process is down.
    if (restarted && e?.code === "session-taken-over") e.message += ` Its idle process had been stopped for this send: open it with ${rec.open ?? `claude --resume ${rec.sessionId}`}.`;
    throw e;
  }
  // In use again: a `stop` archived it (done), and the watcher brings it back to its active threads.
  markSessionArchived(threadId, false);
  // A send unsettles it, as a send does on T3 and Codex: the watcher tracks it again, and a Remote Control turn-off
  // its settle queued is dropped.
  if (rec.settledAt != null) {
    markSession(threadId, "settledAt", false);
    clearRemoteControlOff(threadId);
  }
  const run = deps.run ?? runClaude;
  // The CLI couldn't be started, refused (it exited with an error code) or woke a copy: the prompt never reached
  // this session, so its id goes from the sent log again. A timeout, or a CLI ended by a signal, is left as it is:
  // the prompt may have gone in.
  const notSent = () => forgetSentMessage(bot, threadId, messageId);
  let res;
  try {
    res = await run(["--resume", rec.sessionId, "--bg", "--", text], { cwd: rec.worktree ?? undefined });
  } catch (e) {
    notSent();
    throw e;
  }
  if (Number.isInteger(res.code) && res.code !== 0 && !res.timedOut) {
    notSent();
    throw cliFailure(`claude --resume ${agent.id} --bg`, res, rec.worktree ?? "");
  }
  if (res.code !== 0 || res.timedOut) {
    // Timed out or ended by a signal: the prompt may have gone in (a `--key` retry looks before sending again).
    const err = cliFailure(`claude --resume ${agent.id} --bg`, res, rec.worktree ?? "");
    err.outcomeUnknown = true;
    throw err;
  }
  const woke = parseBackgrounded(res.stdout);
  if (woke.copied || (woke.shortId && woke.shortId !== agent.id)) {
    notSent();
    // Not the bot's session: put the copy away (stop, then delete it from the list) rather than leave it working.
    if (woke.shortId) {
      await run(["stop", woke.shortId], {}).catch(() => null);
      await run(["rm", woke.shortId], {}).catch(() => null);
    }
    throw new Error(`Claude Code started a copy (${woke.shortId ?? "unknown id"}) instead of continuing session ${agent.id}, so the copy was stopped and removed, and nothing was sent into the session; try again: ${cliSays(res)}`);
  }
  startedHere.add(messageId);
  return { messageId, resumed: true, ...(restarted ? { restarted: true } : {}) };
}

/**
 * `claude stop` for `stop` and `interrupt`. A `stop` also archives the session (done: the watcher moves it to its
 * Settled section) and reports its end at once, as the Codex backend's does; the bot's next send takes the archive
 * mark off. An `interrupt` leaves the session as it is.
 */
export async function stopSession(threadId, { interrupt = false } = {}, deps = {}) {
  const rec = sessionOf(threadId);
  const agent = await liveEntry(rec, deps);
  const stopped = await stopAgent(agent, deps);
  if (!interrupt) {
    markSessionArchived(threadId, true);
    writeHookEvent({ backend: BACKEND, event: "session-ended", sessionId: rec.sessionId });
  }
  return {
    stopped,
    sessionId: rec.sessionId,
    ...(stopped ? {} : { note: "The session's process had already stopped." }),
    ...(interrupt ? { interrupted: stopped, note: "Claude Code has no mid-turn interrupt from outside, so the session was stopped (claude stop); its conversation is kept and the next send resumes it." } : {}),
  };
}

/** The last assistant message: the transcript's, else the one the turn-ended hook reported. */
function lastAssistantMessage(rec) {
  const read = readTranscript({ sessionId: rec.sessionId, cwd: rec.worktree });
  const fromTranscript = read?.items.filter((i) => i.kind === "assistant").pop()?.text;
  return fromTranscript ?? rec.activity?.messages?.at(-1)?.text ?? null;
}

/** The turn summary `--wait` returns (as T3's: state, lastRunStatus, lastRunId, lastAssistantMessage, pendingApproval). */
export function turnSummary(rec, agent) {
  const a = rec.activity ?? {};
  const activity = agentActivity(agent);
  const lastRunId = a.turn > 0 ? `${rec.threadId}:turn:${a.turn}` : null;
  const approval = waitsOnPermission(agent) || rec.state === "waiting-approval";
  return {
    state: activity === "busy" ? "running" : activity === "waiting" ? "waiting" : "idle",
    lastRunStatus: activity === "busy" ? "running" : (a.runStatus ?? null),
    lastRunId,
    running: activity === "busy",
    lastAssistantMessage: lastAssistantMessage(rec),
    pendingApproval: approval ? { id: a.approval?.id ?? null, kind: a.approval?.kind ?? "other", type: "approval", ...(a.approval?.detail ? { detail: a.approval.detail } : {}) } : null,
  };
}

/**
 * Wait until the session's turn is over (`turns.wait`): its process is idle, stopped or waiting on the user. A
 * session that hasn't started its turn yet (just woken) counts only once it was seen working, or GRACE_MS on.
 */
export async function waitForTurn(threadId, { timeoutSec = 600 } = {}, deps = {}) {
  const graceMs = deps.graceMs ?? 15_000;
  const start = Date.now();
  const deadline = start + timeoutSec * 1000;
  let seenWorking = false;
  let agent = null;
  while (Date.now() < deadline) {
    const rec = sessionOf(threadId);
    agent = findAgent(await (deps.listAgents ?? listAgents)(), { sessionId: rec.sessionId });
    const activity = agentActivity(agent);
    if (activity === "busy") seenWorking = true;
    if (activity === "waiting" || (activity !== "busy" && (seenWorking || Date.now() - start > graceMs))) {
      // The watcher drains the hooks' events every second: give it that long to number the turn.
      await sleep(deps.drainMs ?? 1500);
      return turnSummary(sessionOf(threadId), agent);
    }
    await sleep(deps.pollMs ?? 2000);
  }
  throw new Error(`Timed out after ${timeoutSec}s waiting for session ${threadId}'s turn to finish (${agentActivity(agent)})`);
}

/** `compact`: `/compact` sent like a follow-up (refused while a turn runs); `--wait` waits for the compaction. */
export async function compactSession(bot, threadId, { wait = false, timeoutRaw, beforeDispatch } = {}, deps = {}) {
  const timeoutSec = wait ? parseTimeoutSec(timeoutRaw) : null;
  const startedAt = new Date().toISOString();
  const sent = await sendPrompt(bot, threadId, "/compact", { beforeDispatch, command: "compact" }, deps);
  const out = { ok: true, threadId, messageId: sent.messageId, landed: "started" };
  if (!wait) return out;
  const deadline = Date.now() + timeoutSec * 1000;
  while (Date.now() < deadline) {
    const rec = sessionOf(threadId);
    const at = readTranscript({ sessionId: rec.sessionId, cwd: rec.worktree })?.compactedAt;
    if (at && at >= startedAt) return { ...out, compacted: true, compactedAt: at };
    await sleep(deps.pollMs ?? 2000);
  }
  return { ...out, compacted: false, wait: { ok: false, error: `No compaction showed in the session's transcript within ${timeoutSec}s` } };
}

/** Model and effort for a launch (`models.validate`): a Claude Code alias or full model id. */
export function validateModel({ instanceId, model, effort }) {
  if (instanceId && instanceId !== BACKEND) {
    throw Object.assign(new Error(`A Claude Code session runs on Claude Code itself: --instance must be left out (or be "${BACKEND}")`), {
      check: "instance",
      fix: `Leave out --instance (or pass --instance ${BACKEND}).`,
    });
  }
  if (typeof model !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._[\]-]{0,79}$/.test(model)) {
    throw Object.assign(new Error(`--model "${model ?? ""}" is not a Claude Code model: an alias (haiku, sonnet, opus, fable) or a full model id`), {
      check: "model",
      fix: "Pass a Claude Code model alias (haiku, sonnet, opus, fable) or a full model id.",
    });
  }
  if (effort !== undefined && !EFFORTS.has(effort)) {
    throw Object.assign(new Error(`--effort is one of ${[...EFFORTS].join(", ")}`), {
      check: "effort",
      fix: `Pass one of --effort ${[...EFFORTS].join(" | ")} (or drop --effort).`,
    });
  }
  return { modelSelection: { instanceId: BACKEND, model, ...(effort ? { effort } : {}) }, warnings: [] };
}
