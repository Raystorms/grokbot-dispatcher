import { randomUUID } from "node:crypto";
import { refused } from "../errors.js";
import { runWorktreeCommand } from "../../worktree/prepare.js";
import { normalizePathNative } from "../../fs-paths.js";
import { createWorktreeSignals } from "../../worktree/signals.js";
import { claimedWorktreePaths } from "../../state/worktree-claims.js";
import { isRecord, readSessionRegistry, sessionHoldsWorktree, sessionSummary, sessionWorktreeHolders } from "../../state/session-registry.js";
import { recordSentMessage } from "../../state/sent-log.js";
import { nextSentPromptId, sessionEvents, sessionRunOrdinal, sessionShellThread } from "../../sessions/session-feed.js";
import { createUsageReader } from "../../wake/usage.js";
import { appLink, codexBin, withDaemon } from "./daemon.js";
import { runProcess } from "../../repo/run.js";
import { BACKEND } from "./feed.js";
import { isThreadId, resolveThreadId, sessionOf } from "./ids.js";
import { createCodexStream } from "./live.js";
import { buildCodexReadView, waitingOf } from "./read.js";
import { turnSettings } from "./sandbox.js";
import { approveRequest, compactThread, interruptTurn, landingOf, launchThread, markBusy, sendPrompt, setModel, settingsOf, stopSession, waitForTurn } from "./session-ops.js";
import { settleSession, unsettleSession } from "./settle.js";
import { releaseSession, resumeThread, withArchiveLock } from "./writer.js";
import { INSTANCE_ID, keptRateLimits, noteRateLimitsRead, usageAccounts, usageOutput } from "./usage.js";

/**
 * `codex` backend: Codex threads on the user's own Codex app-server daemon (daemon.js), driven over its JSON-RPC
 * control socket, so every thread a bot starts is one the user can list, open live (`codex resume --remote unix://
 * <id>`, the `open` command in `launch` and in the session registry), read and take over with Codex's own tools.
 * Its threads are sessions in the shared registry (lib/state/session-registry.js) and its watcher feed is the shared
 * session feed (lib/sessions/session-feed.js), fed from the daemon's live notifications (live.js, feed.js). Its
 * threads run in a worktree, with full access (no sandbox, nothing asks) unless the bot narrows `--runtime`, which
 * gives the workspace-write sandbox with approvals on request (sandbox.js); approvals stay the user's (or the bot's
 * `approve`). The daemon holds a thread it has loaded, so the ChatGPT app can't continue
 * it meanwhile: the watcher follows a thread only while its turn runs, and `takeover` and `stop` have the daemon let
 * go of it now (writer.js); `appLink` opens it in the app. `settle` archives the thread in the app as well as marking
 * the session settled, and `unsettle` unarchives it (settle.js), so `archive` / `unarchive` would do the same and
 * refuse, pointing at those; no projects, rename, fork or limits: those commands report `unsupported-capability`.
 */

/** Uncommitted changes and the processes running in the session's worktree (the stall check; macOS and Linux). */
const worktreeSignals = createWorktreeSignals();
const STATUS_TIMEOUT_MS = 5_000;

/** Every codex session in the registry (all bots). */
function codexSessions() {
  return Object.values(readSessionRegistry().sessions).filter((r) => isRecord(r) && r.backend === BACKEND);
}

/** The neutral thread summary of a session. */
function summaryOf(rec) {
  return {
    id: rec.threadId,
    title: rec.name ?? null,
    projectId: null,
    status: sessionShellThread(rec).status,
    settled: rec.settledAt != null,
    archived: rec.archivedAt != null,
    instanceId: INSTANCE_ID,
    model: rec.codex?.model ?? null,
    worktreePath: rec.worktree ?? null,
    branch: rec.branch ?? null,
    open: rec.open ?? null,
    appLink: appLink(rec.sessionId),
  };
}

/** A shell thread of the feed, with this backend's instance (the wake's usage block names it). */
const withInstance = (thread) => ({ ...thread, providerInstanceId: INSTANCE_ID });

/**
 * Which worktrees this bot's codex sessions hold (sessionHoldsWorktree: not stopped, and not settled or archived unless
 * still in a turn or waiting on an approval), plus its active worktree claims: a worktree is never reused under a session that may still run in it.
 */
export async function codexBusyWorktrees(botId, deps = {}) {
  const busyPaths = new Set();
  const heldPaths = new Set();
  const pathReasons = new Map();
  for (const p of claimedWorktreePaths(botId, deps.nowMs ?? Date.now(), deps)) {
    const native = normalizePathNative(p);
    busyPaths.add(native);
    pathReasons.set(native, "active 30-minute worktree claim");
  }
  for (const rec of codexSessions()) {
    if (rec.bot.toLowerCase() !== String(botId).toLowerCase() || !rec.worktree || !sessionHoldsWorktree(rec)) continue;
    if (deps.releaseThreadId && rec.threadId === deps.releaseThreadId && rec.state !== "busy" && rec.state !== "waiting-approval") continue;
    const native = normalizePathNative(rec.worktree);
    busyPaths.add(native);
    heldPaths.add(native);
    pathReasons.set(native, `codex session ${rec.threadId} (${rec.state})`);
  }
  return { busyPaths, heldPaths, threadsChecked: true, pathReasons, t3Reachable: true };
}

/** The model catalog's entry for `model` and its efforts (`model/list`). */
async function findModel(model, { start = true } = {}) {
  const list = await withDaemon((c) => c.request("model/list", {}), { start });
  const models = Array.isArray(list?.data) ? list.data : [];
  const idOf = (m) => m?.id ?? m?.model;
  const found = models.find((m) => idOf(m) === model);
  return { found, known: models.map(idOf).filter(Boolean) };
}

const events = sessionEvents(BACKEND);

/** Turns `read` looks at: the newest READ_TURNS, or READ_ALL_TURNS with --all (or when more came since the last read). */
const READ_TURNS = 10;
const READ_ALL_TURNS = 50;

export const codexBackend = {
  name: BACKEND,

  /** Nothing to read per bot: the daemon runs as the user, signed in with the user's own Codex login. */
  connect: async () => ({}),

  auth: {
    /** Whether Codex is signed in (`account/read`); there is no key of the dispatcher's own to keep. */
    async ensure() {
      const answer = await withDaemon((c) => c.request("account/read", {}));
      if (!answer?.account) {
        const err = new Error("Codex is not signed in: run `codex login` (the codex backend uses your own Codex login)");
        err.code = "auth-required";
        throw err;
      }
      return { backend: BACKEND, account: { type: answer.account.type, ...(answer.account.planType ? { planType: answer.account.planType } : {}) }, expiresAt: null };
    },
    renew: async () => ({ renewed: false, expiresAt: null, renewAt: null, lastRenewAt: null }),
  },

  health: {
    /**
     * `codex login status` within `timeoutMs`: whether the CLI is there and signed in (it reads its own login in the
     * Codex home; no daemon is started, no model called). What it prints is only matched, never kept: the login's kind
     * ("ChatGPT" or "API key") is all that is shown.
     */
    async status(_session, { timeoutMs = STATUS_TIMEOUT_MS } = {}) {
      const label = "Codex";
      if (process.platform === "win32") return { label, state: "unreachable", detail: "not on Windows", hint: "The codex backend runs on macOS and Linux (it talks to Codex's Unix socket)." };
      const res = await runProcess(codexBin(), ["login", "status"], { timeoutMs });
      if (res.code === null && !res.timedOut) return { label, state: "not-installed", hint: "Install Codex (npm i -g @openai/codex), or set GROKBOT_DISPATCHER_CODEX_BIN to its full path." };
      if (res.timedOut) return { label, state: "unreachable", detail: "`codex login status` timed out", hint: "Run `codex login status` in a terminal to see why." };
      const text = `${res.stdout}\n${res.stderr}`;
      if (/not logged in/i.test(text)) return { label, state: "needs-login", hint: "Run `codex login`." };
      if (res.code === 0 && /logged in/i.test(text)) {
        const kind = /chatgpt/i.test(text) ? "ChatGPT" : /api key/i.test(text) ? "API key" : null;
        return { label, state: "ready", ...(kind ? { detail: `signed in (${kind})` } : {}) };
      }
      return { label, state: "unreachable", detail: "`codex login status` failed", hint: "Run `codex login status` in a terminal to see why." };
    },
  },

  threads: {
    async list() {
      return codexSessions().map(summaryOf);
    },
    async get(_session, threadId) {
      try {
        return summaryOf(sessionOf(threadId));
      } catch {
        return null;
      }
    },
    /** The session's record, and the Codex thread as the daemon has it (no turns). */
    async snapshot(_session, threadId) {
      const rec = sessionOf(threadId);
      const read = await withDaemon((c) => c.request("thread/read", { threadId: rec.sessionId }));
      return { session: sessionSummary(rec), thread: read?.thread ?? null };
    },
    resolveId: async (session, raw) => resolveThreadId(raw, { bot: session.bot }),
    owns: (_session, id) => isThreadId(id),
  },

  turns: {
    /** No project or instance: a thread runs in a worktree (`--worktree`) on the user's Codex. */
    launchOptions: () => ({ required: [] }),
    launch: (session, spec) => launchThread(session, spec),
    send: (session, threadId, text, opts) => sendPrompt(session, threadId, text, opts),
    landing: async (_session, _threadId, messageId) => landingOf(messageId),
    wait: (session, threadId, opts) => waitForTurn(session, threadId, opts),
  },

  messages: {
    /** Recent turns (`thread/turns/list`; with --all, more of them), as the `read` view (read.js). */
    async read(_session, threadId, { last, all, steps, role, local } = {}) {
      const rec = sessionOf(threadId);
      // Read from the thread's history: it needn't be loaded for that.
      const recent = async (limit) => {
        const page = await withDaemon((c) => c.request("thread/turns/list", { threadId: rec.sessionId, limit, sortDirection: "desc", itemsView: steps ? "full" : "summary" }));
        return Array.isArray(page?.data) ? [...page.data].reverse() : null;
      };
      const limit = all ? READ_ALL_TURNS : READ_TURNS;
      let turns = await recent(limit);
      const { cursor, sent } = local?.() ?? {};
      // More turns since the bot's last read than one page holds: read further back, so none of them is skipped.
      const hasCursorItem = (list) => list.some((t) => (Array.isArray(t?.items) ? t.items : []).some((i) => i?.id === cursor.itemId));
      if (!all && cursor?.itemId && turns?.length >= limit && !hasCursorItem(turns)) turns = (await recent(READ_ALL_TURNS)) ?? turns;
      const shell = sessionShellThread(rec);
      const status = {
        title: rec.name ?? null,
        state: shell.status,
        settled: rec.settledAt != null,
        archived: rec.archivedAt != null,
        model: rec.codex?.model ?? null,
        instance: INSTANCE_ID,
        ...(rec.worktree ? { worktreePath: rec.worktree } : {}),
        ...(rec.open ? { open: rec.open } : {}),
      };
      return buildCodexReadView({ turns: turns ?? undefined, rec, status, cursor, last, all, steps, role, sent });
    },
  },

  requests: {
    /** Codex's questions (request_user_input) are answered in the session itself. */
    async answer(_session, { threadId }) {
      const rec = sessionOf(threadId);
      throw new Error(`Codex questions are answered in the session: open it with ${rec.open ?? "codex resume --remote unix://"} and answer there`);
    },
    approve: (session, args) => approveRequest(session, args),
    /**
     * `send`'s open-request check, from the session registry (one state-file read, no daemon call): the session's
     * pending approval while it waits on one, when `approve` can answer it (an ask for input, feed.js `input`, is the user's, in the session).
     */
    pending: (_session, threadId) => {
      const rec = sessionOf(threadId);
      if (rec.state !== "waiting-approval" || rec.activity?.approval?.input === true) return [];
      return waitingOf(rec).map(({ type, requestId, kind, decisions }) => ({ type, requestId, kind, decisions }));
    },
  },

  /** `takeover`: the daemon lets go of the thread so the user can continue it in the ChatGPT app (writer.js). */
  handoff: {
    release: (session, threadId) => releaseSession(session, threadId),
  },

  control: {
    interrupt: (session, threadId) => interruptTurn(session, threadId),
    stop: (session, threadId) => stopSession(session, threadId),
    compact: (session, threadId, opts) => compactThread(session, threadId, opts),
  },

  models: {
    /** Checked against the daemon's model catalog (`model/list`). The one instance is `codex`. */
    async validate(session, { instanceId, model, effort }) {
      const warnings = [];
      if (instanceId && instanceId !== INSTANCE_ID) warnings.push(`--instance ${instanceId} is not used: the codex backend runs every thread on your Codex (instance "${INSTANCE_ID}")`);
      let found;
      let known;
      try {
        ({ found, known } = await findModel(model, { start: !session?.dryRun }));
      } catch (e) {
        if (session?.dryRun && (e?.notRunning || e?.code === "codex-unreachable")) {
          throw Object.assign(new Error(`Codex model catalog unavailable during --dry-run: ${e.message}`), {
            code: e.code ?? "codex-unreachable",
            check: "model",
            fix: 'Start the Codex app-server daemon (or run "grokbot-dispatcher doctor") so the model catalog can be checked.',
          });
        }
        throw e;
      }
      if (!found) {
        throw Object.assign(new Error(`Unknown Codex model "${model}" (known: ${known.join(", ") || "none listed"})`), {
          check: "model",
          fix: known.length ? `Pick one of: ${known.join(", ")}.` : "Check available Codex models in the daemon.",
        });
      }
      if (effort) {
        const rawEfforts = found.supportedReasoningEfforts;
        const efforts = (rawEfforts ?? []).map((e) => (typeof e === "string" ? e : e?.reasoningEffort)).filter(Boolean);
        if (Array.isArray(rawEfforts) && efforts.length === 0) {
          throw Object.assign(new Error(`Model ${model} does not support --effort`), {
            check: "effort",
            fix: `Drop --effort (model "${model}" has no reasoning effort option), or pick a model that supports it.`,
          });
        }
        if (efforts.length && !efforts.includes(effort)) {
          throw Object.assign(new Error(`Model ${model} has no effort "${effort}" (it has: ${efforts.join(", ")})`), {
            check: "effort",
            fix: `Pass one of --effort ${efforts.join(" | ")} (or drop --effort).`,
          });
        }
      }
      return { modelSelection: { instanceId: INSTANCE_ID, model, ...(effort ? { effort } : {}) }, warnings };
    },
    instanceOf: async (_session, threadId) => (sessionOf(threadId) ? INSTANCE_ID : null),
    set: async (session, args) => setModel(session, args),
  },

  organize: {
    /** Settled in the registry and archived in the ChatGPT app; unsettled and unarchived (settle.js). */
    settle: (session, threadId, opts = {}) => (opts?.dryRun ? Promise.resolve({ ok: true, dryRun: true }) : settleSession(session, threadId)),
    unsettle: (session, threadId) => unsettleSession(session, threadId),
    archive: async () => {
      throw refused("On the codex backend `settle` archives the thread in the ChatGPT app: use `settle` (and `unsettle` to bring it back)");
    },
    unarchive: async () => {
      throw refused("On the codex backend `unsettle` unarchives the thread in the ChatGPT app: use `unsettle`");
    },
    rename: async () => {
      throw refused("A Codex thread is renamed in Codex itself (/rename in `codex resume`), not by grokbot-dispatcher");
    },
    fork: async () => {
      throw refused("Forking a Codex thread isn't supported by grokbot-dispatcher yet: launch a new thread instead");
    },
  },

  usage: {
    /** The account's rate limits (`account/rateLimits/read`). */
    read: async () => usageOutput(await withDaemon((c) => c.request("account/rateLimits/read", {}))),
    /**
     * For the wake: the limits the watcher's daemon connection was last told (live.js keeps them), else read now;
     * never starts the daemon (a wake without usage is better than a started daemon).
     */
    wakeReader: () =>
      createUsageReader({
        read: async () => {
          const kept = keptRateLimits();
          if (kept) return usageAccounts(kept.answer, { checkedAt: kept.checkedAt });
          const answer = await withDaemon((c) => c.request("account/rateLimits/read", {}), { start: false });
          noteRateLimitsRead(answer);
          return usageAccounts(answer);
        },
      }),
  },

  runs: {
    ordinal: (_session, runId) => sessionRunOrdinal(runId),
  },

  worktrees: {
    /** The git work is lib/worktree/prepare.js; a worktree is held by this bot's codex sessions that aren't stopped. */
    prepare: (_session, opts) => runWorktreeCommand(opts, { resolveBusy: codexBusyWorktrees }),
    /** Any bot's codex session on the checkout that holds it (sessionHoldsWorktree). */
    holders: async (_session, { path }) =>
      sessionWorktreeHolders({ backend: BACKEND, path, holds: sessionHoldsWorktree, label: "codex session" }),
  },

  events: {
    snapshot: async (session) => {
      const shell = await events.snapshot(session);
      return { ...shell, threads: shell.threads.map(withInstance) };
    },
    /** The daemon's live notifications into the shared session stream (live.js). */
    stream: (_session, { onValues, onDrop, onConnectFailed, log }) => createCodexStream({ onValues, onDrop, onConnectFailed, log, mapThread: withInstance }),
    projection: (session, threadId, opts) => events.projection(session, threadId, opts),
    pendingWork: () => [],
    /** The low-usage pause's messages: ids it keeps, and a message steered into a running turn (Codex never cuts a tool off for it). */
    messageIds: () => ({ commandId: `codex-pause-${randomUUID()}`, messageId: `codex-pause-${randomUUID()}` }),
    deliveryFor: (_session, projection) => {
      if ((projection?.runtimeRequests ?? []).some((r) => r?.status === "pending")) return { mode: "held" };
      if ((projection?.runs ?? []).some((r) => r?.status === "running")) return { mode: "steer", delivery: { type: "steer" } };
      return { mode: "idle" };
    },
    /**
     * Send one pause message. Its sent-prompt id goes into the bot's sent log too (the pause records its own id),
     * since that is how the watcher knows the message for the bot's. With `delivery` (the ask), only into the
     * running turn: none running, nothing is sent (`turnEnded`), as the thread has already finished.
     */
    async message(_session, threadId, { text, messageId, delivery, kind }) {
      const rec = sessionOf(threadId);
      // Under the session's lock (as a send): no settle's archive lands on the turn it starts.
      return withArchiveLock(threadId, () => withDaemon(async (c) => {
        await resumeThread(c, rec, "the message was not sent");
        const page = await c.request("thread/turns/list", { threadId: rec.sessionId, limit: 1, sortDirection: "desc", itemsView: "notLoaded" });
        const running = page?.data?.[0]?.status === "inProgress" ? page.data[0] : null;
        if (delivery && !running) return { messageId, turnEnded: true };
        // Recorded once the thread is ours to send into (as send does): one refused leaves no id behind to shift later ones.
        const promptId = nextSentPromptId(rec.bot, threadId, text);
        recordSentMessage(rec.bot, threadId, promptId, { kind });
        const input = [{ type: "text", text, text_elements: [] }];
        if (running) await c.request("turn/steer", { threadId: rec.sessionId, clientUserMessageId: promptId, input, expectedTurnId: running.id });
        else await c.request("turn/start", { threadId: rec.sessionId, clientUserMessageId: promptId, input, ...turnSettings(settingsOf(rec)) });
        markBusy(threadId);
        return { messageId };
      }));
    },
    /** Uncommitted changes and the processes running in the session's worktree (macOS and Linux only). */
    worktreeSignals: (_session, thread) => worktreeSignals(thread),
  },
};
