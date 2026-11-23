import { randomUUID } from "node:crypto";
import { sessionEvents, sessionRunOrdinal } from "../../sessions/session-feed.js";
import { getThread } from "../../state/thread-store.js";
import { isSessionDone, markSession, sessionWorktreeHolders } from "../../state/session-registry.js";
import { createWorktreeSignals, sharedCall } from "../../worktree/signals.js";
import { runWorktreeCommand } from "../../worktree/command.js";
import { findAgent, listAgents } from "./agents.js";
import { cliSays, runClaude } from "./cli.js";
import { compactSession, launchSession, sendPrompt, stopSession, validateModel, waitForTurn, promptLanding } from "./control.js";
import { buildSessionReadView } from "./read-view.js";
import { createClaudeStream } from "./reconcile.js";
import { readStatusFiles } from "./status-file.js";
import { readTranscriptContext } from "./transcript.js";
import { clearRemoteControlOff, queueRemoteControlOff, remoteControlOutcome } from "./rc-settle.js";
import { BACKEND, listThreads, ownsThreadId, resolveThreadId, resolveBusyWorktrees, sessionOf, threadSummary } from "./sessions.js";

/**
 * `claude` backend: Claude Code's own background sessions (`claude --bg`), which the user lists with `claude
 * agents`, opens live with `claude attach <id>`, and reads and takes over there; grokbot-dispatcher starts them
 * and drives them only through the CLI's documented commands (lib/backend/claude/control.js). Each session is
 * one thread, kept in the shared session registry; its hooks report its turns to the watcher
 * (lib/backend/claude/settings.js, the `hook` command), and Claude Code's status files (status-file.js) or
 * `claude agents --json` its live state.
 *
 * Left out: `projects` (Claude Code has none), `requests` (an approval is the user's, in the session), `usage` and
 * `limits` (no documented source of the account's usage reaches a background session: usage is unknown, so wakes
 * carry no usage block and the low-usage pause is off). Some methods refuse with a reason
 * (`unsupported-capability`): changing a session's model, rename and fork (flags on a resume start a copy).
 */

const AUTH_TIMEOUT_MS = 30_000;
/** How long a session's busy state counts as a run going, for `context.of` (Claude's cache lifetime). */
const BUSY_TRUSTED_MS = 60 * 60_000;

function refused(message) {
  const err = new Error(message);
  err.code = "unsupported-capability";
  return err;
}

const shared = sessionEvents(BACKEND);

/** A settled or archived mark on one of this backend's sessions (session-registry.js markSession). */
function markOwn(threadId, field, on) {
  sessionOf(threadId);
  return markSession(threadId, field, on);
}

/**
 * A process of Claude Code itself: its binary (`claude`, or a versioned file under its install folder), or the
 * `caffeinate -i -t <sec>` it starts on macOS to keep the machine awake during a turn (it can outlast the
 * stall check's 5 minutes).
 */
const isClaudeProcess = (p) =>
  /(^|[/\\])claude(\.exe)?$/i.test(String(p?.comm ?? "")) ||
  /[/\\]claude[/\\]versions[/\\]/i.test(String(p?.cmd ?? "")) ||
  /^caffeinate -i -t \d+$/.test(String(p?.cmd ?? "").trim());

/**
 * Claude Code's running processes, read once for every stall check of a pass (WORKTREE_SCAN_TTL_MS), not once per
 * session: its status files (status-file.js), or `claude agents` when they can't answer.
 */
const agentsForStallCheck = sharedCall(async () => readStatusFiles() ?? (await listAgents()));

/**
 * Uncommitted changes and long-running processes in the session's worktree (the stall check); null on Windows.
 * Claude Code's own processes there (the session itself, which stays up between turns) are not jobs.
 */
const worktreeSignals = createWorktreeSignals({
  filter: async (processes) => {
    const agents = await agentsForStallCheck().catch(() => []);
    const own = new Set(agents.map((a) => a.pid).filter(Boolean));
    return processes.filter((p) => !own.has(p.pid) && !isClaudeProcess(p));
  },
});

export const claudeBackend = {
  name: BACKEND,

  /** Nothing to read up front: the CLI holds the user's own login. */
  connect: async () => ({}),

  auth: {
    /** `claude auth status` (JSON); only whether a login is there and its kind are kept (never the account's email). */
    async ensure() {
      const res = await runClaude(["auth", "status", "--json"], { timeoutMs: AUTH_TIMEOUT_MS });
      let data = null;
      try {
        data = JSON.parse(res.stdout);
      } catch {
        /* text, or nothing */
      }
      if (!data?.loggedIn) {
        const err = new Error(`Claude Code is not signed in: run \`claude\` and log in (/login) once. ${res.code === 0 ? "" : cliSays(res)}`.trim());
        err.code = "auth-required";
        throw err;
      }
      return { backend: BACKEND, loggedIn: true, authMethod: data.authMethod ?? null, subscriptionType: data.subscriptionType ?? null, expiresAt: null };
    },
    /** The CLI renews its own login: nothing to do. */
    renew: async () => ({ renewed: false, expiresAt: null, renewAt: null, lastRenewAt: null }),
  },

  health: {
    /**
     * `claude auth status --json` within the caller's `timeoutMs`: whether the CLI is there and signed in (it reads
     * its own login, starts no session and calls no model). Only `loggedIn` and the login's kind are kept (never the
     * account's email or anything else it prints).
     */
    async status(_session, { timeoutMs = AUTH_TIMEOUT_MS } = {}) {
      const label = "Claude Code";
      let res;
      try {
        res = await runClaude(["auth", "status", "--json"], { timeoutMs });
      } catch {
        return { label, state: "not-installed", hint: "Install Claude Code (its `claude` CLI), or set GROKBOT_DISPATCHER_CLAUDE_BIN to its full path." };
      }
      if (res.timedOut) return { label, state: "unreachable", detail: "`claude auth status` timed out", hint: "Run `claude auth status` in a terminal to see why." };
      let data = null;
      try {
        data = JSON.parse(res.stdout);
      } catch {
        /* an older CLI, or an error */
      }
      if (typeof data?.loggedIn !== "boolean") {
        return { label, state: "unreachable", detail: "it didn't report its login", hint: "Update Claude Code (`claude update`), then look again." };
      }
      if (!data.loggedIn) return { label, state: "needs-login", hint: "Run `claude` and sign in (/login)." };
      const kind = typeof data.authMethod === "string" ? data.authMethod.slice(0, 40) : null;
      return { label, state: "ready", ...(kind ? { detail: `signed in (${kind})` } : {}) };
    },
  },

  threads: {
    list: (_s, opts) => listThreads(opts),
    async get(_s, threadId) {
      try {
        return threadSummary(sessionOf(threadId));
      } catch {
        return null;
      }
    },
    /** The registry record and Claude Code's own entry for the session (`thread <id>`). */
    async snapshot(_s, threadId) {
      const rec = sessionOf(threadId);
      return { session: rec, agent: findAgent(await listAgents(), { sessionId: rec.sessionId }) };
    },
    resolveId: async (session, raw) => resolveThreadId(raw, { bot: session.bot }),
    owns: (_s, id) => ownsThreadId(id),
  },

  context: {
    /**
     * For `send`'s cold-and-large guard (lib/context-guard.js): the session's transcript, its size estimated from the
     * last reply's token usage (Claude Code reports no context size of its own). A turn running counts as warm.
     */
    of: async (_s, threadId) => {
      const rec = sessionOf(threadId);
      const read = readTranscriptContext({ sessionId: rec.sessionId, cwd: rec.worktree });
      if (!read) return null;
      // A run going, or one waiting on an approval, is still the session's live run: warm (rc-settle.js's mayRun). Only
      // while that state is recent: a record left busy by a session that died mid-turn would otherwise stay warm for good.
      const mayRun = rec.state === "busy" || rec.state === "waiting-approval" || rec.activity?.runStatus === "running";
      const stateMs = Date.parse(rec.stateAt ?? "");
      const active = mayRun && Number.isFinite(stateMs) && Date.now() - stateMs < BUSY_TRUSTED_MS;
      return { provider: "claude", active, ...read, tokensFrom: read.tokens === null ? null : "estimate" };
    },
  },

  turns: {
    /** No option is required; `--remote-control` may be given (Claude Code's Remote Control, off by default). */
    launchOptions: () => ({ required: [], optional: ["remote-control"] }),
    launch: (session, spec) => launchSession(session.bot, spec),
    send: (session, threadId, text, opts) => sendPrompt(session.bot, threadId, text, opts),
    /** A follow-up always starts a turn (one is refused while a turn runs); one sent by another process is unknown. */
    landing: async (_s, _threadId, messageId) => promptLanding(messageId),
    wait: (_s, threadId, opts) => waitForTurn(threadId, opts),
  },

  messages: {
    async read(_s, threadId, { last, all, steps, role, local } = {}) {
      const rec = sessionOf(threadId);
      const agent = findAgent(await listAgents().catch(() => []), { sessionId: rec.sessionId });
      const { cursor, sent } = local?.() ?? {};
      const model = getThread(threadId)?.model ?? null;
      return buildSessionReadView(rec, agent, { cursor, sent, last, all, steps, role, model });
    },
  },

  control: {
    interrupt: (_s, threadId) => stopSession(threadId, { interrupt: true }),
    stop: (_s, threadId) => stopSession(threadId),
    compact: (session, threadId, opts) => compactSession(session.bot, threadId, opts),
  },

  models: {
    validate: (_s, args) => validateModel(args),
    instanceOf: async () => BACKEND,
    set: async () => {
      throw refused("A Claude Code session keeps the model it was launched with (a flag on a resume starts a copy): change it in the session with /model, or launch a new one");
    },
  },

  organize: {
    /**
     * Marks in the registry, and the session's Remote Control turned off by the watcher once it is idle (rc-settle.js):
     * `remoteControl` says how that stands. Claude Code has no command to archive a session, so it stays in the Claude
     * app's own list. Unsettling leaves Remote Control as it is (a pending turn-off is dropped): a session launched
     * with it gets it back from Claude Code itself on its next follow-up, which wakes it with its saved options.
     */
    settle: async (_s, threadId, opts = {}) => {
      if (opts?.dryRun) return { ok: true, dryRun: true };
      return { ...markOwn(threadId, "settledAt", true), remoteControl: remoteControlOutcome(queueRemoteControlOff(threadId)) };
    },
    unsettle: async (_s, threadId) => {
      const out = markOwn(threadId, "settledAt", false);
      clearRemoteControlOff(threadId);
      return out;
    },
    archive: async (_s, threadId) => ({ ...markOwn(threadId, "archivedAt", true), remoteControl: remoteControlOutcome(queueRemoteControlOff(threadId)) }),
    unarchive: async (_s, threadId) => {
      const out = markOwn(threadId, "archivedAt", false);
      clearRemoteControlOff(threadId);
      return out;
    },
    rename: async () => {
      throw refused("Claude Code has no command to rename a background session from outside: rename it in the session with /rename");
    },
    fork: async () => {
      throw refused("Forking a Claude Code session isn't supported by grokbot-dispatcher yet: launch a new session instead");
    },
  },

  runs: {
    ordinal: (_s, runId) => sessionRunOrdinal(runId),
  },

  worktrees: {
    /** The git work is lib/worktree/command.js; which worktrees are held comes from the session registry. */
    prepare: (_s, opts) => runWorktreeCommand(opts, { resolveBusy: resolveBusyWorktrees }),
    /** Any bot's session on the checkout that isn't settled or archived (as resolveBusyWorktrees holds one). */
    holders: async (_s, { path }) => sessionWorktreeHolders({ backend: BACKEND, path, holds: (r) => !isSessionDone(r), label: "Claude Code session" }),
  },

  events: {
    snapshot: shared.snapshot,
    stream: (_s, { onValues, log, act = true }) => createClaudeStream({ onValues, log, ...(act ? {} : { rcOff: async () => null }) }),
    projection: shared.projection,
    pendingWork: shared.pendingWork,
    /** The low-usage pause never runs here (usage is unknown), so it has no messages to send. */
    messageIds: () => ({ commandId: randomUUID(), messageId: randomUUID() }),
    deliveryFor: () => ({ mode: "none" }),
    message: async () => {
      throw refused("The low-usage pause doesn't run on Claude Code sessions (their usage is unknown)");
    },
    /**
     * Uncommitted changes and long-running processes in the session's worktree (the stall check); null on Windows.
     * Claude Code's own processes there (the session itself, which stays up between turns) are not jobs.
     */
    worktreeSignals: (_s, thread) => worktreeSignals(thread),
  },
};
