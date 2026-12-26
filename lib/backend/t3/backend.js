// Over 400 lines: it is the t3Backend object, one entry per contract method, each wiring a T3 module to the contract;
// the T3 logic is in those modules, so a split would only scatter the one table a reader looks a method up in.
import { ensureSharedToken } from "./auth.js";
import { t3DefaultRuntimeMode } from "./runtime-default.js";
import { threadProgress } from "./progress.js";
import { readModelManifest } from "./config.js";
import { runWorktreeCommand } from "../../worktree/prepare.js";
import { buildLaunchPayload, findThreadFromLostLaunch, launchRuntimeMode, launchThreadWithAttachments, parentRuntimeMode, workspaceStrategyFromFlags } from "./launch.js";
import { prepareLocalBranchForLaunch } from "../../worktree/local-branch.js";
import { assertNoActiveTurnOnProject, resolveBusyWorktreePaths, worktreeHoldVerdict, worktreeHolders } from "./worktree-busy.js";
import { selectedToggles, instanceRuntimeModes, validateModelSelection } from "./manifest.js";
import { addProject } from "./project-add.js";
import { observeLanding } from "./send-landing.js";
import { pendingWork } from "./pending-work.js";
import { t3Status } from "./health.js";
import { pauseDelivery, pauseMessageCommand, pauseMessageIds } from "./pause-messages.js";
import { createWorktreeSignals } from "../../worktree/signals.js";

/** Uncommitted changes and long-running processes in a thread's worktree (the stall check; macOS and Linux). */
const worktreeSignals = createWorktreeSignals();
import { getShellSnapshot, getThreadSnapshot, resolveProject } from "./client.js";
import { contextOfProjection } from "./context.js";
import { compactThreadContext } from "./thread-compact.js";
import { dispatchOrchestrationCommand, getThreadProjectionOverWs, interruptThreadTurn, sendThreadFollowUp, stopThreadProviderSessions } from "./thread-control.js";
import { isFullThreadId } from "./id.js";
import { findShellThread, resolveThreadId } from "./thread-id.js";
import { botThreads } from "../../state/thread-store.js";
import {
  answerThreadQuestion,
  buildArchiveCommand,
  buildRenameCommand,
  buildSnoozeCommand,
  buildUnarchiveCommand,
  buildUnsettleCommand,
  buildUnsnoozeCommand,
  dispatchSimple,
  forkThread,
  isThreadSettled,
  respondToApproval,
  setThreadModel,
} from "./thread-manage.js";
import { openRequests } from "./thread-read.js";
import { readThreadView } from "./read-view.js";
import { settleWithSchedules } from "./settle-schedules.js";
import { snoozeFields } from "../../thread-snooze.js";
import { waitForThreadSettled } from "./thread-wait.js";
import { renewSharedToken } from "./renew.js";
import { trackKeyUse } from "./key-use.js";
import { resolveToken } from "./token-pick.js";
import { setLimitAutoResume } from "./limits.js";
import { readUsageAccounts, readUsageFromCaches } from "./usage.js";
import { readDisabledInstances } from "./instance-access.js";
import { createUsageReader } from "../../wake/usage.js";
import { createShellStream } from "./shell-stream.js";
import { fetchWebSocketTicket, newMessageId, orchestrationWsUrl } from "./ws-rpc.js";
import { codedError } from "../../coded-error.js";

/**
 * `t3` backend: T3 Code over its orchestration protocol 2 (HTTP shell/thread snapshots, the /ws
 * Effect RPC). The session is the shared T3 API key (token-pick.js), read once per worker.
 * This module only wires T3's modules to the contract (lib/backend/index.js) and translates T3's
 * shapes where the contract is neutral (thread summaries); the T3 logic stays in those modules.
 */

const tokenOf = async (session) => (await session.connect()).token;

/** A refusal (client.js `t3-auth`) as the contract's `auth-required`. */
function authRequired(e) {
  e.code = "auth-required";
  return e;
}

/**
 * A method T3 refused the shared key for (expired, revoked): renew it (renew.js; nothing is minted when
 * another process already replaced the key, it is just read again), then run the method once more with
 * the new key, when that is safe: T3 refused the method's first request with the key (a 401/403 comes
 * before T3 does anything, and a method sends the key before any local change), or the method only reads
 * (`readOnly`). A refusal after T3 accepted the key earlier in the call (the key expired half way, after a
 * change may have gone through) is not run again: the key is still renewed, and the error says to check
 * and repeat. The session is read only when the method needs it, and held to what it read, so the retry is
 * known to run with the renewed key. Leaves with the contract's codes: `auth-required` when the key is
 * refused again (or no new key came, or the call was not repeated), `auth-renew-failed` when the renewal failed.
 */
export function authed(fn, { readOnly = false, renew = renewSharedToken } = {}) {
  const held = (session) => {
    let creds = null;
    return { bot: session.bot, reset: session.reset, connect: () => (creds ??= session.connect()), read: () => creds };
  };
  return async (session, ...args) => {
    const first = held(session);
    const call = trackKeyUse(() => fn(first, ...args));
    try {
      return await call.result;
    } catch (e) {
      if (e?.code !== "t3-auth") throw e;
      if (session?.dryRun) throw authRequired(e);
      const refused = await first.read()?.catch(() => null);
      if (!refused) throw authRequired(e);
      try {
        await renew({ reason: "refused", refusedToken: refused.token });
      } catch (renewError) {
        session.reset();
        throw codedError(`${e.message.replace(/\s*Re-run auth:.*$/, "")} ${renewError?.message ?? renewError}`, "auth-renew-failed", { status: e.status });
      }
      session.reset();
      if ((await session.connect()).token === refused.token) throw authRequired(e);
      if (!readOnly && call.use.accepted > 0) {
        e.message = `${e.message.replace(/\s*Re-run auth:.*$/, "")} It was refused part way through, so the command was not repeated; the key has been renewed: check what it did, then run it again if needed.`;
        throw authRequired(e);
      }
      try {
        return await fn(held(session), ...args);
      } catch (again) {
        throw again?.code === "t3-auth" ? authRequired(again) : again;
      }
    }
  };
}

/** The neutral thread summary of a T3 shell thread (archived ones included). */
export function threadSummary(t) {
  return {
    id: t.id,
    title: t.title,
    projectId: t.projectId,
    status: t.status,
    settled: isThreadSettled(t),
    archived: t.archivedAt != null,
    ...snoozeFields(t),
    // Whether it holds its worktree (worktreeHoldVerdict): settled or archived, still while a run goes or a request waits.
    holdsWorktree: worktreeHoldVerdict(t).holds,
    instanceId: t.providerInstanceId,
    model: t.modelSelection?.model,
    ...selectedToggles(t.modelSelection),
    worktreePath: t.worktreePath,
    branch: t.branch,
  };
}

/** T3's workspace strategy for a launch: an existing worktree, or the project's checkout (on a branch). */
function launchWorkspace(workspace, branch) {
  const worktree = workspace?.type === "worktree";
  return workspaceStrategyFromFlags(
    { worktree },
    worktree ? { path: workspace.path, branch: workspace.branch } : null,
    branch,
  );
}

/** Settle, unsettle, archive, unarchive, snooze, unsnooze: one command each, same payload as T3's UI. */
const simple = (build) => async (session, threadId) => dispatchSimple(await tokenOf(session), build(threadId));
/** `simple`, with `fields` set on its output (over anything the dispatch returned). */
const simpleWith = (build, fields) => {
  const run = simple(build);
  return async (session, threadId) => ({ ...(await run(session, threadId)), ...fields });
};

export const t3Backend = {
  name: "t3",

  /** The shared T3 API key, the same for every bot (bots are told apart by --bot); never printed. */
  connect: (ctx) => resolveToken({ dryRun: Boolean(ctx?.dryRun) }),

  auth: {
    ensure: () => ensureSharedToken(),
    /** Renew the shared key when it expires within renew.js's RENEW_BEFORE_MS (or now, with `force`). */
    renew: (_session, { force = false } = {}) => renewSharedToken({ reason: force ? "forced" : "expiring" }),
  },

  health: {
    /** T3 is installed, running and accepts the shared key (health.js); no session needed. */
    status: (_session, opts) => t3Status(opts),
  },

  projects: {
    async list(session) {
      const shell = await getShellSnapshot(await tokenOf(session));
      return (shell.projects ?? []).map((p) => ({ id: p.id, title: p.title, workspaceRoot: p.workspaceRoot }));
    },
    add: async (session, { path, title }) => addProject(await tokenOf(session), { path, title }),
  },

  threads: {
    /** Live threads; with `archived`, then the archived ones not already listed. */
    async list(session, { archived = false } = {}) {
      const shell = await getShellSnapshot(await tokenOf(session));
      const live = shell.threads ?? [];
      if (!archived) return live.map(threadSummary);
      const ids = new Set(live.map((t) => t.id));
      const rest = [];
      for (const t of shell.archivedThreads ?? []) {
        if (ids.has(t.id)) continue;
        ids.add(t.id);
        rest.push(t);
      }
      return [...live, ...rest].map(threadSummary);
    },
    async get(session, threadId) {
      const found = findShellThread(await getShellSnapshot(await tokenOf(session)), threadId);
      return found ? threadSummary(found) : null;
    },
    snapshot: async (session, threadId) => getThreadSnapshot(await tokenOf(session), threadId),
    /**
     * A short id (`f00dcafe`): the bot's T3 threads in its log first, then T3's threads (the session is read
     * only then). Another backend's records are left out: their ids are not T3's.
     */
    resolveId: (session, raw) =>
      resolveThreadId(raw, {
        botId: session.bot,
        readLog: (bot) => botThreads(bot).filter((rec) => rec?.backend === t3Backend.name),
        fetchShell: async () => getShellSnapshot(await tokenOf(session)),
      }),
    /** A full T3 id (`thread:…`: anything holding a `:`); no I/O. */
    owns: (_session, id) => isFullThreadId(id),
  },

  /** What the current turn is doing, from the thread projection (progress.js). */
  progress: {
    // `timeoutMs`: the RPC gives up (and closes its socket) then, so a slow read can't keep the CLI up after it printed.
    of: async (session, threadId, { timeoutMs } = {}) =>
      threadProgress(await getThreadProjectionOverWs(await tokenOf(session), threadId, timeoutMs ? { timeoutMs } : {})),
  },
  context: {
    /** For `send`'s cold-and-large guard (lib/context-guard.js): one read of the thread's projection, no turn. */
    // The HTTP snapshot, not the socket's projection: that one keeps only the latest items, so it can miss the first
    // prompt. `timeoutMs`: the request is aborted then, so a slow T3 never holds the send up for long.
    of: async (session, threadId, { timeoutMs } = {}) => {
      const token = await tokenOf(session);
      const deps = timeoutMs ? { fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) }) } : {};
      return contextOfProjection(await getThreadSnapshot(token, threadId, deps));
    },
  },
  turns: {
    /** A thread is launched in a T3 project, on a provider instance (models.validate checks the instance). */
    launchOptions: () => ({ required: ["project", "instance"] }),
    /**
     * Launch a thread with its first message (`orchestration.launchThread`).
     * @param {object} spec
     * @param {string} spec.project id, title or workspace path
     * @param {{ type: "local", branch?: string, base?: string } | { type: "worktree", path: string, branch: string }} spec.workspace
     *   `local` with a branch: the project checkout is switched to it first (refused while a thread on it runs),
     *   and fast-forwarded to `base` (or `origin/<branch>`, else `origin/<default>`) when it is behind

     * @param {string} [spec.parentThreadId] the T3 thread that runs the launch (T3CODE_THREAD_ID): without --runtime the
     *   new thread takes its runtime mode
     * @param {string} [spec.recoverOnWorktree] a worktree grokbot-dispatcher just prepared: if the launch's answer is
     *   lost, the thread T3 created on it anyway is taken as the result (`recovered.warning` says so)
     * @returns {Promise<{ threadId, resumed, attachments, projectId, projectTitle, workspaceStrategy, branch, messageId, runtimeMode, warnings?, checkout?, recovered? }>}
     *   `runtimeMode`: the mode the thread runs in (the one asked for, or the widest the instance offers below it: `warnings` says so);
     *   `runtimeFrom`: where it came from (launch.js launchRuntimeMode): "flag" (--runtime), "parent" (the T3 thread
     *   that runs the launch, `parentThreadId`), "t3-project" / "t3-settings" (T3's default runtime mode:
     *   lib/backend/t3/runtime-default.js) or "default" (none of them: full access)
     *   `checkout`: what the local branch switch did (lib/worktree/local-branch.js), when there was one
     */
    async launch(session, { project, title, modelSelection, runtimeMode, parentThreadId, workspace, prompt, attachments = [], recoverOnWorktree, dryRun = false }) {
      const token = await tokenOf(session);
      const shell = await getShellSnapshot(token);
      const proj = resolveProject(shell, project);
      let branch = workspace?.type === "worktree" ? (workspace.branch ?? null) : null;
      let checkout = null;
      if (workspace?.type !== "worktree" && workspace?.branch) {
        const { branch: switched, defaultBranch, defaultRef, ...outcome } = await prepareLocalBranchForLaunch(
          { repoPath: proj.workspaceRoot, branchName: workspace.branch, base: workspace.base, token, projectId: proj.id, dryRun },
          { shell, assertNoActiveTurn: assertNoActiveTurnOnProject },
        );
        branch = switched;
        checkout = outcome;
      }
      const workspaceStrategy = launchWorkspace(workspace, branch);
      // No --runtime: the mode of the T3 thread running this launch (unless the project's own T3 override is narrower),
      // else T3's own default (the project's, else T3's), else full access.
      const parent = runtimeMode ? null : parentRuntimeMode(shell, parentThreadId);
      const byDefault = runtimeMode ? null : await t3DefaultRuntimeMode(token, proj.id);
      const fitted = launchRuntimeMode({ flag: runtimeMode, parent, byDefault, supported: instanceRuntimeModes(modelSelection.instanceId), instanceId: modelSelection.instanceId });
      const { runtimeFrom } = fitted;
      const payload = buildLaunchPayload({
        projectId: proj.id,
        title,
        modelSelection,
        runtimeMode: fitted.runtimeMode,
        workspaceStrategy,
        promptText: prompt,
        messageId: newMessageId(),
      });
      const made = {
        projectId: proj.id,
        projectTitle: proj.title,
        workspaceStrategy,
        branch,
        messageId: payload.initialMessage.messageId,
        runtimeMode: fitted.runtimeMode,
        runtimeFrom,
        ...(fitted.warning ? { warnings: [fitted.warning] } : {}),
        ...(checkout ? { checkout } : {}),
      };
      if (dryRun) {
        return { dryRun: true, workspaceRoot: proj.workspaceRoot ?? null, attachments: [], ...made };
      }
      try {
        return { ...(await launchThreadWithAttachments(token, payload, attachments)), ...made };
      } catch (e) {
        // The request reached T3 but the answer was lost: T3 may have created the thread. If it
        // did, take that thread as the launch result instead of suggesting a second launch.
        if (!recoverOnWorktree || !e?.outcomeUnknown) throw e;
        const found = await findThreadFromLostLaunch(token, {
          worktreePath: recoverOnWorktree,
          threadIdsBefore: new Set([...(shell.threads ?? []), ...(shell.archivedThreads ?? [])].map((t) => t.id)),
        });
        if (!found) throw e;
        const warning = `The launch answer was lost (${e.message}), but T3 created thread ${found.id} on ${recoverOnWorktree}; using it.${attachments.length ? " Its attachments may be missing (grokbot-dispatcher discarded the uploads)." : ""}`;
        return { threadId: found.id, resumed: false, attachments: [], ...made, recovered: { warning } };
      }
    },
    send: async (session, threadId, text, { attachments, beforeDispatch, fold, ownMessage, fast, ultracode, dryRun } = {}) =>
      sendThreadFollowUp(await tokenOf(session), threadId, text, { attachments, beforeDispatch, fold, ownMessage, fast, ultracode, dryRun }),
    landing: async (session, threadId, messageId) => observeLanding(await tokenOf(session), threadId, messageId),
    wait: async (session, threadId, { timeoutSec } = {}) => waitForThreadSettled(await tokenOf(session), threadId, { timeoutSec }),
  },

  messages: {
    /** The `read` view of the thread's projection with what its delegated helpers wait on (read-view.js), and the next read position. */
    read: async (session, threadId, opts) => readThreadView(await tokenOf(session), threadId, opts),
  },

  requests: {
    answer: async (session, args) => answerThreadQuestion(await tokenOf(session), args),
    approve: async (session, args) => respondToApproval(await tokenOf(session), args),
    /** What the thread waits on, for `send`'s open-request check: one read of its projection, cut off at `timeoutMs`. */
    pending: async (session, threadId, { timeoutMs } = {}) =>
      openRequests(await getThreadProjectionOverWs(await tokenOf(session), threadId, timeoutMs ? { timeoutMs } : {})),
  },

  control: {
    interrupt: async (session, threadId) => interruptThreadTurn(await tokenOf(session), threadId),
    stop: async (session, threadId) => stopThreadProviderSessions(await tokenOf(session), threadId),
    compact: async (session, threadId, opts) => compactThreadContext(await tokenOf(session), threadId, opts),
  },

  models: {
    /** Checked against T3's model manifest (~/.t3/userdata/model-manifest.json); no session needed. */
    validate: (_session, args) => validateModelSelection({ ...args, manifest: readModelManifest() }),
    async instanceOf(session, threadId) {
      const projection = await getThreadProjectionOverWs(await tokenOf(session), threadId);
      return projection?.thread?.providerInstanceId ?? null;
    },
    set: async (session, args) => setThreadModel(await tokenOf(session), args),
  },

  organize: {
    /** Clears orphaned requests when needed, then cleans up the settled thread's bound schedules. */
    settle: async (session, threadId, opts = {}) => settleWithSchedules(await tokenOf(session), threadId, opts),
    unsettle: simple(buildUnsettleCommand),
    archive: simple(buildArchiveCommand),
    unarchive: simple(buildUnarchiveCommand),
    /** The title is checked before the session is read (an empty one fails without T3). */
    async rename(session, threadId, title) {
      const command = buildRenameCommand(threadId, title);
      const result = await dispatchSimple(await tokenOf(session), command);
      return { title: command.title, ...result };
    },
    fork: async (session, args) => forkThread(await tokenOf(session), args),
  },

  /**
   * T3's own snooze (`thread.snooze` / `thread.unsnooze`, as T3's app sends them) with no wake time: T3 requires one,
   * so it is SNOOZE_INDEFINITE_UNTIL (lib/thread-snooze.js). T3 refuses it while an approval waits or a run is queued. T3
   * itself takes a snooze off when a message is sent into the thread (a `send`, or the user typing in it), and when
   * the thread is settled or pinned.
   */
  snooze: {
    snooze: simpleWith(buildSnoozeCommand, { snoozed: true }),
    unsnooze: simpleWith(buildUnsnoozeCommand, { snoozed: false }),
  },

  limits: {
    /** Arm (or with `off`, disarm) T3's own resume of a thread stopped by a usage limit (limits.js). */
    async autoResume(session, threadId, opts = {}) {
      const token = await tokenOf(session);
      const live = findShellThread(await getShellSnapshot(token), threadId);
      // Read again right before the command goes out (see setLimitAutoResume).
      return setLimitAutoResume(token, live, opts, { recheck: async () => findShellThread(await getShellSnapshot(token), threadId) });
    },
  },

  usage: {
    /** From the provider usage caches T3 keeps (~/.t3/caches, usage.js); no session needed. */
    read: () => readUsageFromCaches(),
    wakeReader: () => createUsageReader({ read: () => readUsageAccounts() }),
  },

  instances: {
    /** Those T3 won't start a thread on, machine-wide or in the project (instance-access.js), from its live settings. */
    disabled: async (session, opts) => readDisabledInstances(await tokenOf(session), opts),
  },

  runs: {
    /** T3 run ids end in ":ordinal:<n>"; extract the trailing integer for ordering. */
    ordinal: (_session, runId) => {
      const m = /(\d+)$/.exec(String(runId ?? ""));
      return m ? Number(m[1]) : 0;
    },
  },

  worktrees: {
    /**
     * T3-specific: a worktree is held by any T3 thread on it that is not settled, archived or deleted
     * (lib/backend/t3/worktree-busy.js), so preparing one reads T3's threads. The git work is lib/worktree/prepare.js.
     */
    prepare: async (session, opts) => runWorktreeCommand(opts, { token: await tokenOf(session), resolveBusy: resolveBusyWorktreePaths }),
    /** Any T3 thread on the checkout that isn't settled; without a usable key, the logged ones (worktree-busy.js). */
    holders: async (session, { path }) => worktreeHolders(await tokenOf(session).catch(() => null), path),
  },

  events: {
    snapshot: async (session) => getShellSnapshot(await tokenOf(session)),
    /** `orchestration.subscribeShell` over /ws (shell-stream.js); a socket that can't open drops the session. */
    stream: (session, { onValues, onDrop, onConnectFailed, log }) =>
      createShellStream({
        openSocket: async () => {
          try {
            const { ticket, baseUrl } = await authed(async (s) => fetchWebSocketTicket(await tokenOf(s)), { readOnly: true })(session);
            return new WebSocket(orchestrationWsUrl(baseUrl, ticket));
          } catch (e) {
            session.reset();
            throw e;
          }
        },
        onValues,
        onDrop,
        onConnectFailed,
        log,
      }),
    projection: async (session, threadId, opts = {}) => getThreadProjectionOverWs(await tokenOf(session), threadId, opts),
    /** The low-usage pause's messages (pause-messages.js): fresh ids, how one reaches a running turn, and the send. */
    messageIds: () => pauseMessageIds(),
    deliveryFor: (_session, projection) => pauseDelivery(projection),
    message: async (session, threadId, message) => dispatchOrchestrationCommand(await tokenOf(session), pauseMessageCommand(threadId, message)),
    /** The thread's `pendingBackgroundTasks` in the contract's shape (pending-work.js). */
    pendingWork: (_session, thread) => pendingWork(thread),
    /**
     * Whether the thread's worktree has uncommitted changes and which processes run inside it.
     * Returns null on Windows or when the thread has no worktreePath. No I/O when not applicable.
     */
    worktreeSignals: (_session, thread) => worktreeSignals(thread),
  },
};

/**
 * Methods that don't send the key (no session, or their own handling): every other one renews a refused
 * key once (authed). `events.stream` returns at once; its socket opens through authed. READ_ONLY methods
 * change nothing in T3, so they are retried even when the key was refused part way through.
 */
const KEYLESS = new Set(["auth.ensure", "auth.renew", "health.status", "turns.launchOptions", "usage.read", "usage.wakeReader", "models.validate", "threads.owns", "events.stream", "events.pendingWork", "events.worktreeSignals", "events.messageIds", "events.deliveryFor"]);
const READ_ONLY = new Set([
  "projects.list", "threads.list", "threads.get", "threads.snapshot", "threads.resolveId", "progress.of", "context.of",
  "turns.landing", "turns.wait", "messages.read", "requests.pending", "models.instanceOf", "events.snapshot", "events.projection", "instances.disabled",
]);
for (const [group, impl] of Object.entries(t3Backend)) {
  if (!impl || typeof impl !== "object") continue;
  for (const [method, fn] of Object.entries(impl)) {
    const name = `${group}.${method}`;
    if (!KEYLESS.has(name)) impl[method] = authed(fn, { readOnly: READ_ONLY.has(name) });
  }
}
