#!/usr/bin/env node
import { parseArgv, commandHelp } from "../lib/parse-args.js";
import { inspectAttachmentPaths, summarizeAttachments } from "../lib/attachments.js";
import { printJson, fail } from "../lib/output.js";
import { ensureBotToken } from "../lib/auth.js";
import { resolveToken } from "../lib/token-pick.js";
import { getShellSnapshot, getThreadSnapshot, resolveProject } from "../lib/t3-client.js";
import { readModelManifest } from "../lib/config.js";
import { validateModelSelection } from "../lib/manifest.js";
import {
  buildLaunchPayload,
  findThreadFromLostLaunch,
  launchThreadWithAttachments,
  readPromptForCommand,
  resolveRuntimeMode,
  withPreparedWorktree,
  workspaceStrategyFromFlags,
} from "../lib/launch.js";
import { appendThreadRecord, readThreadLog } from "../lib/thread-log.js";
import { consumeWorktreeClaim } from "../lib/worktree-claims.js";
import { assertBotMayUseThread } from "../lib/thread-access.js";
import { resolveThreadId } from "../lib/thread-id.js";
import {
  interruptThreadTurn,
  sendThreadFollowUp,
  stopThreadProviderSessions,
} from "../lib/thread-control.js";
import { parseTimeoutSec, waitForThreadSettled } from "../lib/thread-wait.js";
import { compactThreadContext } from "../lib/thread-compact.js";
import { readUsageFromCaches } from "../lib/usage.js";
import { runWorktreeCommand } from "../lib/commands/worktree-cmd.js";
import { prepareLocalBranchForLaunch } from "../lib/local-branch.js";
import { dryRunWatchDir, expandHome } from "../lib/paths.js";
import { addProject } from "../lib/project-add.js";
import { buildReadView, parseLast, readReadState, saveReadCursor } from "../lib/thread-read.js";
import {
  answerThreadQuestion,
  botTitle,
  buildArchiveCommand,
  buildRenameCommand,
  buildSettleCommand,
  buildUnarchiveCommand,
  buildUnsettleCommand,
  dispatchSimple,
  forkThread,
  isThreadSettled,
  parseAnswersJson,
  respondToApproval,
  setThreadModel,
} from "../lib/thread-manage.js";
import { getThreadProjectionOverWs } from "../lib/thread-control.js";
import {
  beginWait,
  endWait,
  recordAnsweredRequest,
  recordSentMessage,
  seenKeysFromTurn,
  sentByThread,
} from "../lib/sent-log.js";
import { TERMINAL_RUN_STATUSES } from "../lib/notify-state.js";
import { HELD_STATES, readTakeovers, takeoverState, updateTakeover } from "../lib/takeover.js";
import { newMessageId } from "../lib/ws-rpc.js";
import { ensureWatcherRunning, runWatcher, stopWatcher, watcherStatus } from "../lib/watcher.js";
import { runNotifyCommand } from "../lib/commands/notify-cmd.js";
import { observeLanding } from "../lib/send-landing.js";
import { setLimitAutoResume } from "../lib/usage-limit.js";
import { parsePauseAt, pauseView } from "../lib/usage-pause.js";
import { findShellThread } from "../lib/thread-id.js";

/** Commands that lazily start the thread watcher (never on system startup). */
const WATCHER_COMMANDS = new Set([
  "projects",
  "threads",
  "thread",
  "launch",
  "send",
  "compact",
  "interrupt",
  "stop",
  "read",
  "settle",
  "unsettle",
  "answer",
  "approve",
  "model",
  "fork",
  "rename",
  "archive",
  "unarchive",
  "takeover",
  "handback",
  "auto-resume",
]);

/** settle / unsettle / archive / unarchive: one command each, same payload as T3's UI. */
const SIMPLE_THREAD_COMMANDS = {
  settle: buildSettleCommand,
  unsettle: buildUnsettleCommand,
  archive: buildArchiveCommand,
  unarchive: buildUnarchiveCommand,
};

/** Backstop on a `--wait` mark in the sent log, should the process die without clearing it. */
const WAIT_MARK_SLACK_MS = 60_000;

/**
 * `--wait` on a thread: the watcher holds the thread's wakes while this runs (`beginWait` must
 * already have been called) and won't wake the bot for what the result shows.
 */
async function waitAndRecord(bot, threadId, token, timeoutSec) {
  let turn = null;
  try {
    turn = await waitForThreadSettled(token, threadId, { timeoutSec });
    return turn;
  } finally {
    try {
      endWait(bot, threadId, seenKeysFromTurn(turn, TERMINAL_RUN_STATUSES));
    } catch {
      /* the mark expires on its own */
    }
  }
}

/**
 * Local bookkeeping after T3 already created a thread (launch, fork). If it fails (e.g. a log file
 * that isn't valid JSON), still report the new thread's id, so the bot doesn't launch it again.
 */
function recordCreatedThread(threadId, what, fn) {
  try {
    fn();
  } catch (e) {
    fail(
      `${what} succeeded (thread ${threadId}), but t3bot could not record it locally, so the watcher won't track it: ${e?.message ?? e}`,
      1,
      { threadId, created: true },
    );
  }
}

/**
 * The full thread id for a --thread value (or the id positional): a short one (`f00dcafe`) is resolved
 * from the bot's registry, else T3's threads, the same way for every command (see resolveThreadId).
 */
function fullThreadId(raw, bot) {
  return resolveThreadId(raw, { botName: bot, fetchShell: async () => getShellSnapshot((await resolveToken({ botName: bot })).token) });
}

/** --bot and --thread (or the thread id as the first positional) for thread commands. */
async function botAndThread(cmd, parsed) {
  const bot = parsed.values.bot;
  const raw = parsed.values.thread ?? parsed.positional[1];
  if (!bot || !raw) fail(`${cmd} requires --bot <name> and --thread <id>`);
  return { bot, threadId: await fullThreadId(raw, bot) };
}

async function main() {
  let parsed;
  try {
    parsed = parseArgv(process.argv.slice(2));
  } catch (e) {
    fail(e.message);
  }

  if (parsed.flags.help || parsed.positional.length === 0) {
    printJson({ ok: true, help: commandHelp() });
    return;
  }

  const cmd = parsed.positional[0];
  const { flags, values } = parsed;

  if (parsed.lists.attach && cmd !== "launch" && cmd !== "send") fail("--attach works with launch and send only");

  if (WATCHER_COMMANDS.has(cmd)) ensureWatcherRunning();

  try {
    switch (cmd) {
      case "watch": {
        // Dry run: its own pid/state/log dir, so it never clashes with (or marks states for) the real watcher.
        const dryRun = Boolean(flags["dry-run"]);
        if (dryRun && !process.env.T3BOT_WATCH_DIR) process.env.T3BOT_WATCH_DIR = dryRunWatchDir();
        if (flags.run) {
          await runWatcher({ dryRun });
          break;
        }
        if (flags.stop) {
          printJson({ ok: true, ...stopWatcher() });
          break;
        }
        if (flags.status) {
          printJson({ ok: true, ...watcherStatus() });
          break;
        }
        const started = ensureWatcherRunning({ force: true, dryRun });
        if (started.started) await new Promise((r) => setTimeout(r, 1500));
        printJson({ ok: true, ensure: started, ...watcherStatus() });
        break;
      }
      case "notify": {
        printJson(await runNotifyCommand(parsed.positional[1], { values, flags }));
        break;
      }
      case "auth": {
        const bot = values.bot;
        if (!bot) fail("auth requires --bot <name>");
        const result = await ensureBotToken(bot);
        printJson({ ok: true, ...result, tokenPath: result.tokenPath });
        break;
      }
      case "projects": {
        const { token } = await resolveToken({ botName: values.bot });
        const shell = await getShellSnapshot(token);
        const projects = (shell.projects ?? []).map((p) => ({
          id: p.id,
          title: p.title,
          workspaceRoot: p.workspaceRoot,
        }));
        printJson({ ok: true, projects });
        break;
      }
      case "project": {
        const sub = parsed.positional[1];
        if (sub !== "add") fail('project requires subcommand "add"');
        const bot = values.bot;
        if (!bot || !values.path) fail("project add requires --bot <name> and --path <absolute folder>");
        const { token } = await resolveToken({ botName: bot });
        printJson(await addProject(token, { path: values.path, title: values.title }));
        break;
      }
      case "threads": {
        const { token, botName } = await resolveToken({ botName: values.bot });
        const shell = await getShellSnapshot(token);
        const shellThreads = shell.threads ?? [];
        if (!values.bot) {
          printJson({
            ok: true,
            threads: shellThreads.map((t) => ({
              id: t.id,
              title: t.title,
              projectId: t.projectId,
              status: t.status,
            })),
          });
          break;
        }
        const log = readThreadLog(botName);
        const byId = new Map(shellThreads.map((t) => [t.id, t]));
        for (const t of shell.archivedThreads ?? []) if (!byId.has(t.id)) byId.set(t.id, t);
        const takeovers = readTakeovers().threads;
        const merged = log.map((rec) => {
          const live = byId.get(rec.threadId);
          return {
            ...rec,
            status: live?.status ?? "unknown",
            liveTitle: live?.title ?? null,
            ...(live ? { settled: isThreadSettled(live), archived: live.archivedAt != null } : {}),
            ...(HELD_STATES.has(takeovers[rec.threadId]?.state) ? { takeover: takeovers[rec.threadId].state } : {}),
          };
        });
        printJson({ ok: true, bot: botName, threads: merged });
        break;
      }
      case "thread": {
        if (!parsed.positional[1]) fail("thread requires <id>");
        const threadId = await fullThreadId(parsed.positional[1], values.bot);
        const { token } = await resolveToken({ botName: values.bot });
        const detail = await getThreadSnapshot(token, threadId);
        printJson({ ok: true, threadId, snapshot: detail });
        break;
      }
      case "worktree": {
        const bot = values.bot;
        const repoPath = values["repo-path"];
        if (!bot || !repoPath) fail("worktree requires --bot <name> and --repo-path <path>");
        const { token } = await resolveToken({ botName: bot });
        const result = await runWorktreeCommand(
          {
            botName: bot,
            repoPath,
            branch: values.branch,
            explainOnly: Boolean(flags.explain),
            skipLfs: Boolean(flags["skip-lfs"]),
          },
          { token },
        );
        printJson(result);
        break;
      }
      case "launch": {
        const bot = values.bot;
        const project = values.project;
        const instanceId = values.instance;
        const model = values.model;
        if (!bot || !project || !instanceId || !model || !values.title?.trim()) {
          fail("launch requires --bot --project --instance --model --title");
        }
        const title = botTitle(bot, values.title);
        const promptText = readPromptForCommand(values, "launch");
        // Checked before anything is created (worktree, branch, thread): a bad path fails the command.
        const attachments = inspectAttachmentPaths(parsed.lists.attach ?? []);
        const manifest = readModelManifest();
        const validation = validateModelSelection({
          manifest,
          instanceId,
          model,
          effort: values.effort,
        });
        const { modelSelection, warnings: modelWarnings } = validation;
        const runtimeMode = resolveRuntimeMode(values, flags);
        // Low-usage pause threshold for this thread (null = off even if the bot has a default).
        const pauseAt = values["pause-at"] !== undefined ? parsePauseAt(values["pause-at"]) : undefined;
        if (flags.local && flags.worktree) {
          fail("use only one of --local or --worktree");
        }
        if (flags["skip-lfs"] && !(flags.worktree && values["repo-path"])) {
          fail("--skip-lfs needs --worktree with --repo-path (t3bot prepares that worktree without LFS content)");
        }

        let worktreeInfo = null;
        /** Set once t3bot made or switched a worktree, so a failure before the thread exists names it. */
        let preparedWorktree = null;
        if (flags.worktree) {
          if (values["worktree-path"] && values.branch) {
            worktreeInfo = {
              path: expandHome(values["worktree-path"]),
              branch: values.branch,
            };
          } else if (values["repo-path"]) {
            const { token: wtToken } = await resolveToken({ botName: bot });
            const wt = await runWorktreeCommand(
              {
                botName: bot,
                repoPath: values["repo-path"],
                branch: values.branch,
                skipLfs: Boolean(flags["skip-lfs"]),
              },
              { token: wtToken },
            );
            worktreeInfo = { path: wt.path, branch: wt.branch, skipLfs: Boolean(wt.skipLfs) };
            preparedWorktree = worktreeInfo;
          } else {
            fail("--worktree requires --repo-path or both --worktree-path and --branch");
          }
        }

        let token;
        let shell;
        let proj;
        let launchBranch = worktreeInfo?.branch ?? null;
        let workspaceStrategy;
        let payload;
        let launched;
        let launchWaitError = null;
        let recoveredLaunchWarning = null;
        try {
          ({ token } = await resolveToken({ botName: bot }));
          shell = await getShellSnapshot(token);
          proj = resolveProject(shell, project);

          if (!flags.worktree && values.branch) {
            const prepared = await prepareLocalBranchForLaunch(
              {
                repoPath: proj.workspaceRoot,
                branchName: values.branch,
                token,
                projectId: proj.id,
              },
              { shell },
            );
            launchBranch = prepared.branch;
          }

          workspaceStrategy = workspaceStrategyFromFlags(flags, worktreeInfo, launchBranch);

          payload = buildLaunchPayload({
            projectId: proj.id,
            title,
            modelSelection,
            runtimeMode,
            workspaceStrategy,
            promptText,
            messageId: newMessageId(),
          });

          launched = await launchThreadWithAttachments(token, payload, attachments);
        } catch (e) {
          if (!preparedWorktree) throw e;
          // The request reached T3 but the answer was lost: T3 may have created the thread. If it
          // did, take that thread as the launch result instead of suggesting a second launch.
          const found =
            e?.outcomeUnknown && shell
              ? await findThreadFromLostLaunch(token, {
                  worktreePath: preparedWorktree.path,
                  threadIdsBefore: new Set([...(shell.threads ?? []), ...(shell.archivedThreads ?? [])].map((t) => t.id)),
                })
              : null;
          if (!found) throw withPreparedWorktree(e, preparedWorktree);
          launched = { threadId: found.id, resumed: false, attachments: [] };
          recoveredLaunchWarning = `The launch answer was lost (${e.message}), but T3 created thread ${found.id} on ${preparedWorktree.path}; using it.${attachments.length ? " Its attachments may be missing (t3bot discarded the uploads)." : ""}`;
        }
        // Before the thread is tracked, so the watcher can't wake the bot for the run it waits on.
        let waitSec = null;
        if (flags.wait) {
          try {
            waitSec = parseTimeoutSec(values.timeout);
            beginWait(bot, launched.threadId, Date.now() + waitSec * 1000 + WAIT_MARK_SLACK_MS);
          } catch (e) {
            waitSec = null;
            launchWaitError = e.message;
          }
        }
        recordCreatedThread(launched.threadId, "Launch", () => {
          appendThreadRecord(bot, {
            threadId: launched.threadId,
            projectId: proj.id,
            projectTitle: proj.title,
            instanceId,
            model: modelSelection.model,
            workspace: flags.worktree ? "worktree" : "local",
            worktreePath: worktreeInfo?.path,
            branch: launchBranch,
            title,
            ...(pauseAt !== undefined ? { pauseAt } : {}),
            createdAt: new Date().toISOString(),
          });
          recordSentMessage(bot, launched.threadId, payload.initialMessage.messageId);
        });
        if (worktreeInfo?.path) {
          try {
            consumeWorktreeClaim(bot, worktreeInfo.path);
          } catch {
            /* the claim expires on its own */
          }
        }

        const launchOut = {
          ok: true,
          threadId: launched.threadId,
          resumed: launched.resumed,
          projectId: proj.id,
          workspaceStrategy,
          ...(pauseAt !== undefined ? { pauseAt } : {}),
          ...(worktreeInfo?.skipLfs ? { skipLfs: true } : {}),
          ...(launched.attachments.length ? { attachments: summarizeAttachments(launched.attachments) } : {}),
          ...(recoveredLaunchWarning ? { recoveredFromLostReply: true } : {}),
          ...(modelWarnings?.length || recoveredLaunchWarning
            ? { warnings: [...(modelWarnings ?? []), ...(recoveredLaunchWarning ? [recoveredLaunchWarning] : [])] }
            : {}),
        };
        if (launchWaitError) {
          launchOut.wait = { ok: false, error: launchWaitError };
        } else if (waitSec !== null) {
          try {
            launchOut.turn = await waitAndRecord(bot, launched.threadId, token, waitSec);
          } catch (e) {
            launchOut.wait = { ok: false, error: e.message };
          }
        }
        printJson(launchOut);
        break;
      }
      case "compact": {
        const bot = values.bot;
        if (!bot || !values.thread) fail("compact requires --bot <name> and --thread <id>");
        const threadId = await fullThreadId(values.thread, bot);
        assertBotMayUseThread(bot, threadId, flags);
        const { token } = await resolveToken({ botName: bot });
        const result = await compactThreadContext(token, threadId, {
          wait: Boolean(flags.wait),
          timeoutRaw: values.timeout,
          beforeDispatch: (messageId) => recordSentMessage(bot, threadId, messageId),
        });
        printJson(result);
        break;
      }
      case "send": {
        const bot = values.bot;
        if (!bot || !values.thread) fail("send requires --bot <name> and --thread <id>");
        const threadId = await fullThreadId(values.thread, bot);
        assertBotMayUseThread(bot, threadId, flags);
        const promptText = readPromptForCommand(values, "send");
        const attachments = inspectAttachmentPaths(parsed.lists.attach ?? []);
        const waitSec = flags.wait ? parseTimeoutSec(values.timeout) : null;
        const { token } = await resolveToken({ botName: bot });
        let waitMarked = false;
        let sent;
        try {
          sent = await sendThreadFollowUp(token, threadId, promptText, {
            attachments,
            beforeDispatch: (messageId) => {
              recordSentMessage(bot, threadId, messageId);
              if (waitSec !== null) {
                beginWait(bot, threadId, Date.now() + waitSec * 1000 + WAIT_MARK_SLACK_MS);
                waitMarked = true;
              }
            },
          });
        } catch (e) {
          if (waitMarked) endWait(bot, threadId);
          throw e;
        }
        // Where it ended up: a new turn, steered into the running one, queued, held or stuck.
        const landing = await observeLanding(token, threadId, sent.messageId);
        const out = { ok: true, threadId, ...sent, ...landing };
        if (waitSec !== null) {
          try {
            out.turn = await waitAndRecord(bot, threadId, token, waitSec);
          } catch (e) {
            out.wait = { ok: false, error: e.message };
          }
        }
        printJson(out);
        break;
      }
      case "interrupt": {
        const bot = values.bot;
        if (!bot || !values.thread) fail("interrupt requires --bot <name> and --thread <id>");
        const threadId = await fullThreadId(values.thread, bot);
        assertBotMayUseThread(bot, threadId, flags);
        const { token } = await resolveToken({ botName: bot });
        const result = await interruptThreadTurn(token, threadId);
        printJson({ ok: true, threadId, ...result });
        break;
      }
      case "stop": {
        const bot = values.bot;
        if (!bot || !values.thread) fail("stop requires --bot <name> and --thread <id>");
        const threadId = await fullThreadId(values.thread, bot);
        assertBotMayUseThread(bot, threadId, flags);
        const { token } = await resolveToken({ botName: bot });
        const result = await stopThreadProviderSessions(token, threadId);
        printJson({ ok: true, threadId, ...result });
        break;
      }
      case "read": {
        // Reading changes nothing in T3, so it works on any thread (no ownership check).
        const bot = values.bot;
        if (!bot || !(values.thread ?? parsed.positional[1])) fail("read requires a thread id and --bot <name> (read <id> --bot <name>)");
        const threadId = await fullThreadId(values.thread ?? parsed.positional[1], bot);
        if (values.last !== undefined && flags.all) fail("use only one of --last or --all");
        const last = parseLast(values.last);
        const { token } = await resolveToken({ botName: bot });
        const detail = await getThreadSnapshot(token, threadId);
        const projection = detail?.projection ?? detail;
        const cursor = readReadState(bot).threads[threadId];
        const { view, cursor: next } = buildReadView(projection, cursor, {
          last,
          all: Boolean(flags.all),
          steps: Boolean(flags.steps),
          sent: sentByThread(threadId),
        });
        saveReadCursor(bot, threadId, next);
        const held = takeoverState(threadId);
        const pause = pauseView(threadId);
        printJson({
          ok: true,
          threadId,
          ...view,
          ...(pause ? { pause } : {}),
          ...(held && HELD_STATES.has(held.state) ? { takeover: { state: held.state, since: held.since ?? held.at } } : {}),
        });
        break;
      }
      case "takeover":
      case "handback": {
        // takeover: the user has the thread; notifications stay held (settling still ends tracking).
        // handback: the bot has it again; the watcher resumes from the current state, no replay.
        const { bot, threadId } = await botAndThread(cmd, parsed);
        assertBotMayUseThread(bot, threadId, flags);
        const now = new Date().toISOString();
        const entry = updateTakeover(threadId, (prev) =>
          cmd === "takeover"
            ? { ...(prev ?? {}), bot, state: "taken-over", since: prev?.since ?? now, at: now }
            : { bot, state: "handed-back", at: now },
        );
        printJson({ ok: true, threadId, action: cmd, takeover: entry });
        break;
      }
      case "auto-resume": {
        // T3 resumes a thread stopped by a usage limit once the limit resets (its own limit recovery).
        const { bot, threadId } = await botAndThread(cmd, parsed);
        assertBotMayUseThread(bot, threadId, flags);
        const pause = pauseView(threadId);
        if (pause && !flags.off) {
          // Paused for low usage: the watcher resumes it, nothing to arm.
          printJson({ ok: true, threadId, autoResume: true, by: "watcher", pause });
          break;
        }
        const { token } = await resolveToken({ botName: bot });
        const live = findShellThread(await getShellSnapshot(token), threadId);
        const result = await setLimitAutoResume(token, live, { off: Boolean(flags.off) });
        printJson({ ok: true, threadId, by: "t3", ...result });
        break;
      }
      case "settle":
      case "unsettle":
      case "archive":
      case "unarchive": {
        const { bot, threadId } = await botAndThread(cmd, parsed);
        assertBotMayUseThread(bot, threadId, flags);
        const { token } = await resolveToken({ botName: bot });
        const result = await dispatchSimple(token, SIMPLE_THREAD_COMMANDS[cmd](threadId));
        printJson({ ok: true, threadId, action: cmd, ...result });
        break;
      }
      case "rename": {
        const { bot, threadId } = await botAndThread(cmd, parsed);
        assertBotMayUseThread(bot, threadId, flags);
        // The bot's own threads keep the "<bot> · " prefix; a thread renamed with --any-thread does not get it.
        const own = readThreadLog(bot).some((r) => r.threadId === threadId);
        const command = buildRenameCommand(threadId, own && values.title?.trim() ? botTitle(bot, values.title) : values.title);
        const { token } = await resolveToken({ botName: bot });
        const result = await dispatchSimple(token, command);
        printJson({ ok: true, threadId, title: command.title, ...result });
        break;
      }
      case "fork": {
        // --run is the watcher's yes/no flag; a run id given that way would be silently dropped.
        if (flags.run) fail("fork takes the run as --from-run <runId>");
        const { bot, threadId } = await botAndThread(cmd, parsed);
        assertBotMayUseThread(bot, threadId, flags);
        const { token } = await resolveToken({ botName: bot });
        const shell = await getShellSnapshot(token);
        const source = [...(shell.threads ?? []), ...(shell.archivedThreads ?? [])].find((t) => t.id === threadId);
        const forked = await forkThread(token, {
          threadId,
          runId: values["from-run"],
          title: values.title,
          shellTitle: source?.title,
          botName: bot,
        });
        const logged = readThreadLog(bot).find((r) => r.threadId === threadId);
        const ownPauseAt = logged && Object.prototype.hasOwnProperty.call(logged, "pauseAt") ? { pauseAt: logged.pauseAt } : {};
        recordCreatedThread(forked.forkThreadId, "Fork", () =>
          appendThreadRecord(bot, {
            threadId: forked.forkThreadId,
            projectId: source?.projectId ?? logged?.projectId,
            projectTitle: logged?.projectTitle,
            instanceId: source?.providerInstanceId ?? logged?.instanceId,
            model: source?.modelSelection?.model ?? logged?.model,
            workspace: logged?.workspace ?? (source?.worktreePath ? "worktree" : "local"),
            worktreePath: source?.worktreePath ?? logged?.worktreePath,
            branch: source?.branch ?? logged?.branch ?? null,
            title: forked.title,
            forkedFrom: threadId,
            ...ownPauseAt,
            createdAt: new Date().toISOString(),
          }),
        );
        const { forkThreadId, ...rest } = forked;
        printJson({ ok: true, sourceThreadId: threadId, threadId: forkThreadId, ...rest });
        break;
      }
      case "model": {
        const { bot, threadId } = await botAndThread(cmd, parsed);
        assertBotMayUseThread(bot, threadId, flags);
        if (!values.model) fail("model requires --model <id> (and --instance <id> to change provider)");
        const { token } = await resolveToken({ botName: bot });
        let instanceId = values.instance;
        if (!instanceId) {
          const projection = await getThreadProjectionOverWs(token, threadId);
          instanceId = projection?.thread?.providerInstanceId;
          if (!instanceId) fail("Could not read the thread's provider instance; pass --instance <id>");
        }
        const { modelSelection, warnings } = validateModelSelection({
          manifest: readModelManifest(),
          instanceId,
          model: values.model,
          effort: values.effort,
        });
        const result = await setThreadModel(token, { threadId, modelSelection });
        printJson({ ok: true, threadId, ...result, ...(warnings?.length ? { warnings } : {}) });
        break;
      }
      case "answer": {
        const { bot, threadId } = await botAndThread(cmd, parsed);
        assertBotMayUseThread(bot, threadId, flags);
        const { token } = await resolveToken({ botName: bot });
        const result = await answerThreadQuestion(token, {
          threadId,
          requestId: values.request,
          answer: values.answer,
          answers: parseAnswersJson(values.answers),
        });
        recordAnsweredRequest(bot, threadId, result.requestId, "answer");
        printJson({ ok: true, threadId, ...result });
        break;
      }
      case "approve": {
        const { bot, threadId } = await botAndThread(cmd, parsed);
        assertBotMayUseThread(bot, threadId, flags);
        const { token } = await resolveToken({ botName: bot });
        const result = await respondToApproval(token, {
          threadId,
          requestId: values.request,
          decision: values.decision,
        });
        recordAnsweredRequest(bot, threadId, result.requestId, "approve");
        printJson({ ok: true, threadId, ...result });
        break;
      }
      case "usage": {
        const summary = readUsageFromCaches();
        printJson({ ok: true, ...summary });
        break;
      }
      default:
        fail(`Unknown command "${cmd}"`, 1, { help: commandHelp() });
    }
  } catch (e) {
    // A launch that failed after t3bot prepared a worktree: name it and how to retry into it.
    const prepared = e?.preparedWorktree ?? {};
    if (e?.code === "t3-auth") {
      // Name the bot whose token was refused (the client code doesn't know it).
      if (values.bot) e.message = e.message.replace("--bot <name>", `--bot ${values.bot}`);
      fail(e, 1, { code: "auth-required", ...prepared });
    }
    const known = ["already-answered", "not-limited", "no-reset-time"].includes(e?.code);
    fail(e, 1, { ...(known ? { code: e.code } : {}), ...prepared });
  }
}

main();
