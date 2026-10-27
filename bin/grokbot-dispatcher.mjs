#!/usr/bin/env node
import { parseArgv, commandHelp } from "../lib/parse-args.js";
import { inspectAttachmentPaths, summarizeAttachments } from "../lib/attachments.js";
import { addNotice, printJson, fail } from "../lib/output.js";
import { openWorker } from "../lib/backends/index.js";
import { readPromptForCommand, resolveRuntimeMode, withPreparedWorktree } from "../lib/launch.js";
import { appendThreadRecord, readThreadLog } from "../lib/thread-log.js";
import { consumeWorktreeClaim } from "../lib/worktree-claims.js";
import { assertBotMayUseThread } from "../lib/thread-access.js";
import { parseTimeoutSec } from "../lib/thread-wait.js";
import { dryRunWatchDir, expandHome } from "../lib/paths.js";
import { parseLast, readReadState, saveReadCursor } from "../lib/thread-read.js";
import { botTitle, parseAnswersJson } from "../lib/thread-manage.js";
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
import { setAutoResumeOptOut } from "../lib/limit-resume.js";
import { ensureWatcherRunning, legacyWatchersRunning, retireLegacyWatchers, runWatcher, stopWatcher, watcherStatus } from "../lib/watcher.js";
import { runNotifyCommand } from "../lib/commands/notify-cmd.js";
import { parsePauseAt, pauseView } from "../lib/usage-pause.js";
import { envName, envValue } from "../lib/env.js";
import { migrateLegacyData } from "../lib/data-migrate.js";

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

/** Backstop on a `--wait` mark in the sent log, should the process die without clearing it. */
const WAIT_MARK_SLACK_MS = 60_000;

/**
 * `--wait` on a thread: the watcher holds the thread's wakes while this runs (`beginWait` must
 * already have been called) and won't wake the bot for what the result shows.
 */
async function waitAndRecord(worker, threadId, timeoutSec) {
  const bot = worker.bot;
  let turn = null;
  try {
    turn = await worker.turns.wait(threadId, { timeoutSec });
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
      `${what} succeeded (thread ${threadId}), but grokbot-dispatcher could not record it locally, so the watcher won't track it: ${e?.message ?? e}`,
      1,
      { threadId, created: true },
    );
  }
}

/**
 * The worker side for a command: the selected backend (lib/backends/, `t3` unless GROKBOT_DISPATCHER_BACKEND names
 * another) bound to the bot's session. Commands reach T3 only through it.
 */
function workerFor(bot) {
  return openWorker({ bot });
}

/**
 * The full thread id for a --thread value (or the id positional): a short one (`f00dcafe`) is resolved
 * from the bot's registry, else the backend's threads, the same way for every command (see resolveThreadId).
 */
function fullThreadId(raw, worker) {
  return worker.threads.resolveId(raw);
}

/** --bot and --thread (or the thread id as the first positional) for thread commands, and the bot's worker. */
async function botAndThread(cmd, parsed) {
  const bot = parsed.values.bot;
  const raw = parsed.values.thread ?? parsed.positional[1];
  if (!bot || !raw) fail(`${cmd} requires --bot <name> and --thread <id>`);
  const worker = workerFor(bot);
  return { bot, worker, threadId: await fullThreadId(raw, worker) };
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

  // First run after the rename: copy the state from ~/.t3/bots (left in place) before anything reads it.
  // Whether the old (non-dry-run) watcher goes away here; an old dry-run one is not replaced.
  let stoppedOld = false;
  try {
    const moved = migrateLegacyData();
    stoppedOld = moved.startWatcher ?? false;
    if (moved.migrated) {
      addNotice(`Copied this tool's data from ${moved.from} to ${moved.to} (the old files stay where they were).`);
      if (moved.unsecured?.length) {
        addNotice(`Could not restrict ${moved.unsecured.join(", ")} in ${moved.to} to the current user; they keep the folder's inherited access.`);
      }
    }
  } catch (e) {
    fail(e, 1, { code: "data-migration-failed" });
  }
  // Every command (also `watch --run`): a watcher running from ~/.t3/bots (main or dry run, any checkout's)
  // goes away, so there is never one per folder. It only tracked the old folder's threads, so its last-seen
  // times are not the new watcher's. An isolated watch dir (a test setup) never stops one.
  if (!envValue("WATCH_DIR")) stoppedOld = retireLegacyWatchers().some((r) => r.retired && r.rel === "") || stoppedOld;

  if (parsed.lists.attach && cmd !== "launch" && cmd !== "send") fail("--attach works with launch and send only");

  // An old watcher stopped here is replaced at once, whatever the command. `watch` (not --dry-run, which is
  // about the dry-run watcher) starts, runs or stops the real one itself; only its --status leaves that to this.
  const realWatch = cmd === "watch" && !flags["dry-run"];
  // Not from an isolated watch dir (a test setup): the watcher started there would be a dry run.
  const replacesOld = stoppedOld && !envValue("WATCH_DIR") && (!realWatch || (flags.status && !flags.run && !flags.stop));
  if (WATCHER_COMMANDS.has(cmd) || replacesOld) ensureWatcherRunning();

  try {
    switch (cmd) {
      case "watch": {
        // Dry run: its own pid/state/log dir, so it never clashes with (or marks states for) the real watcher.
        const dryRun = Boolean(flags["dry-run"]);
        if (dryRun && !envValue("WATCH_DIR")) process.env[envName("WATCH_DIR")] = dryRunWatchDir();
        if (flags.run) {
          await runWatcher({ dryRun });
          break;
        }
        if (flags.stop) {
          printJson({ ok: true, ...stopWatcher() });
          break;
        }
        if (flags.status) {
          // A watcher still running from ~/.t3/bots (its pid file couldn't be removed) wakes bots from the old files.
          const legacy = legacyWatchersRunning();
          printJson({ ok: true, ...watcherStatus(), ...(legacy.length ? { legacyWatchers: legacy } : {}) });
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
        const result = await workerFor(bot).auth.ensure();
        printJson({ ok: true, ...result, tokenPath: result.tokenPath });
        break;
      }
      case "projects": {
        const worker = workerFor(values.bot);
        await worker.connect();
        const projects = await worker.projects.list();
        printJson({ ok: true, projects });
        break;
      }
      case "project": {
        const sub = parsed.positional[1];
        if (sub !== "add") fail('project requires subcommand "add"');
        const bot = values.bot;
        if (!bot || !values.path) fail("project add requires --bot <name> and --path <absolute folder>");
        const worker = workerFor(bot);
        await worker.connect();
        printJson(await worker.projects.add({ path: values.path, title: values.title }));
        break;
      }
      case "threads": {
        const botName = values.bot;
        const worker = workerFor(botName);
        await worker.connect();
        if (!botName) {
          const live = await worker.threads.list();
          printJson({
            ok: true,
            threads: live.map((t) => ({
              id: t.id,
              title: t.title,
              projectId: t.projectId,
              status: t.status,
            })),
          });
          break;
        }
        const all = await worker.threads.list({ archived: true });
        const log = readThreadLog(botName);
        const byId = new Map(all.map((t) => [t.id, t]));
        const takeovers = readTakeovers().threads;
        const merged = log.map((rec) => {
          const live = byId.get(rec.threadId);
          return {
            ...rec,
            status: live?.status ?? "unknown",
            liveTitle: live?.title ?? null,
            ...(live ? { settled: live.settled, archived: live.archived } : {}),
            ...(HELD_STATES.has(takeovers[rec.threadId]?.state) ? { takeover: takeovers[rec.threadId].state } : {}),
          };
        });
        printJson({ ok: true, bot: botName, threads: merged });
        break;
      }
      case "thread": {
        if (!parsed.positional[1]) fail("thread requires <id>");
        const worker = workerFor(values.bot);
        const threadId = await fullThreadId(parsed.positional[1], worker);
        await worker.connect();
        const detail = await worker.threads.snapshot(threadId);
        printJson({ ok: true, threadId, snapshot: detail });
        break;
      }
      case "worktree": {
        const bot = values.bot;
        const repoPath = values["repo-path"];
        if (!bot || !repoPath) fail("worktree requires --bot <name> and --repo-path <path>");
        const worker = workerFor(bot);
        await worker.connect();
        const result = await worker.worktrees.prepare({
          botName: bot,
          repoPath,
          branch: values.branch,
          explainOnly: Boolean(flags.explain),
          skipLfs: Boolean(flags["skip-lfs"]),
        });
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
        const worker = workerFor(bot);
        const title = botTitle(bot, values.title);
        const promptText = readPromptForCommand(values, "launch");
        // Checked before anything is created (worktree, branch, thread): a bad path fails the command.
        const attachments = inspectAttachmentPaths(parsed.lists.attach ?? []);
        const validation = await worker.models.validate({ instanceId, model, effort: values.effort });
        const { modelSelection, warnings: modelWarnings } = validation;
        const runtimeMode = resolveRuntimeMode(values, flags);
        // Low-usage pause threshold for this thread (null = off even if the bot has a default).
        const pauseAt = values["pause-at"] !== undefined ? parsePauseAt(values["pause-at"]) : undefined;
        if (flags.local && flags.worktree) {
          fail("use only one of --local or --worktree");
        }
        if (flags["skip-lfs"] && !(flags.worktree && values["repo-path"])) {
          fail("--skip-lfs needs --worktree with --repo-path (grokbot-dispatcher prepares that worktree without LFS content)");
        }

        let worktreeInfo = null;
        /** Set once grokbot-dispatcher made or switched a worktree, so a failure before the thread exists names it. */
        let preparedWorktree = null;
        if (flags.worktree) {
          if (values["worktree-path"] && values.branch) {
            worktreeInfo = {
              path: expandHome(values["worktree-path"]),
              branch: values.branch,
            };
          } else if (values["repo-path"]) {
            await worker.connect();
            const wt = await worker.worktrees.prepare({
              botName: bot,
              repoPath: values["repo-path"],
              branch: values.branch,
              skipLfs: Boolean(flags["skip-lfs"]),
            });
            worktreeInfo = { path: wt.path, branch: wt.branch, skipLfs: Boolean(wt.skipLfs) };
            preparedWorktree = worktreeInfo;
          } else {
            fail("--worktree requires --repo-path or both --worktree-path and --branch");
          }
        }

        let launched;
        let launchWaitError = null;
        try {
          await worker.connect();
          launched = await worker.turns.launch({
            project,
            title,
            modelSelection,
            runtimeMode,
            workspace: flags.worktree
              ? { type: "worktree", path: worktreeInfo?.path, branch: worktreeInfo?.branch }
              : { type: "local", ...(values.branch ? { branch: values.branch } : {}) },
            prompt: promptText,
            attachments,
            // A launch whose answer is lost may still have made the thread on the worktree grokbot-dispatcher prepared.
            ...(preparedWorktree ? { recoverOnWorktree: preparedWorktree.path } : {}),
          });
        } catch (e) {
          if (!preparedWorktree) throw e;
          throw withPreparedWorktree(e, preparedWorktree);
        }
        const recoveredLaunchWarning = launched.recovered?.warning ?? null;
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
            projectId: launched.projectId,
            projectTitle: launched.projectTitle,
            instanceId,
            model: modelSelection.model,
            workspace: flags.worktree ? "worktree" : "local",
            worktreePath: worktreeInfo?.path,
            branch: launched.branch,
            title,
            ...(pauseAt !== undefined ? { pauseAt } : {}),
            createdAt: new Date().toISOString(),
          });
          recordSentMessage(bot, launched.threadId, launched.messageId);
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
          projectId: launched.projectId,
          workspaceStrategy: launched.workspaceStrategy,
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
            launchOut.turn = await waitAndRecord(worker, launched.threadId, waitSec);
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
        const worker = workerFor(bot);
        const threadId = await fullThreadId(values.thread, worker);
        assertBotMayUseThread(bot, threadId, flags);
        await worker.connect();
        const result = await worker.control.compact(threadId, {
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
        const worker = workerFor(bot);
        const threadId = await fullThreadId(values.thread, worker);
        assertBotMayUseThread(bot, threadId, flags);
        const promptText = readPromptForCommand(values, "send");
        const attachments = inspectAttachmentPaths(parsed.lists.attach ?? []);
        const waitSec = flags.wait ? parseTimeoutSec(values.timeout) : null;
        await worker.connect();
        let waitMarked = false;
        let sent;
        try {
          sent = await worker.turns.send(threadId, promptText, {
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
        const landing = await worker.turns.landing(threadId, sent.messageId);
        const out = { ok: true, threadId, ...sent, ...landing };
        if (waitSec !== null) {
          try {
            out.turn = await waitAndRecord(worker, threadId, waitSec);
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
        const worker = workerFor(bot);
        const threadId = await fullThreadId(values.thread, worker);
        assertBotMayUseThread(bot, threadId, flags);
        await worker.connect();
        const result = await worker.control.interrupt(threadId);
        printJson({ ok: true, threadId, ...result });
        break;
      }
      case "stop": {
        const bot = values.bot;
        if (!bot || !values.thread) fail("stop requires --bot <name> and --thread <id>");
        const worker = workerFor(bot);
        const threadId = await fullThreadId(values.thread, worker);
        assertBotMayUseThread(bot, threadId, flags);
        await worker.connect();
        const result = await worker.control.stop(threadId);
        printJson({ ok: true, threadId, ...result });
        break;
      }
      case "read": {
        // Reading changes nothing in the backend, so it works on any thread (no ownership check).
        const bot = values.bot;
        if (!bot || !(values.thread ?? parsed.positional[1])) fail("read requires a thread id and --bot <name> (read <id> --bot <name>)");
        const worker = workerFor(bot);
        const threadId = await fullThreadId(values.thread ?? parsed.positional[1], worker);
        if (values.last !== undefined && flags.all) fail("use only one of --last or --all");
        const last = parseLast(values.last);
        await worker.connect();
        const { view, cursor: next } = await worker.messages.read(threadId, {
          last,
          all: Boolean(flags.all),
          steps: Boolean(flags.steps),
          // After the thread is fetched, as before: a message sent meanwhile is still the bot's.
          local: () => ({ cursor: readReadState(bot).threads[threadId], sent: sentByThread(threadId) }),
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
        // On by default: the watcher has T3 resume a bot's thread stopped by a usage limit once the limit
        // resets (T3's own limit recovery). `--off` opts the thread out, for every later limit stop too;
        // without it, the thread is back in, and armed now if it is stopped.
        const { bot, worker, threadId } = await botAndThread(cmd, parsed);
        assertBotMayUseThread(bot, threadId, flags);
        const off = Boolean(flags.off);
        // Kept before T3 is told: a watcher arming the thread meanwhile reads it once its arm lands, and undoes it.
        setAutoResumeOptOut(threadId, off, { bot });
        const pause = pauseView(threadId);
        if (pause && !off) {
          // Paused for low usage: the watcher resumes it, nothing to arm.
          printJson({ ok: true, threadId, autoResume: true, by: "watcher", optOut: false, pause });
          break;
        }
        await worker.connect();
        let result;
        try {
          result = await worker.limits.autoResume(threadId, { off });
        } catch (e) {
          // Not stopped by a limit now (or, opting out, nothing T3 could have armed): only the choice changed.
          if (e?.code !== "not-limited" && !(off && e?.code === "no-reset-time")) throw e;
          printJson({ ok: true, threadId, autoResume: !off, optOut: off, limited: e.code !== "not-limited" });
          break;
        }
        printJson({ ok: true, threadId, by: "t3", optOut: off, ...result });
        break;
      }
      case "settle":
      case "unsettle":
      case "archive":
      case "unarchive": {
        const { bot, worker, threadId } = await botAndThread(cmd, parsed);
        assertBotMayUseThread(bot, threadId, flags);
        await worker.connect();
        // settle / unsettle / archive / unarchive: one backend call each (t3: the same payload as T3's UI).
        const result = await worker.organize[cmd](threadId);
        printJson({ ok: true, threadId, action: cmd, ...result });
        break;
      }
      case "rename": {
        const { bot, worker, threadId } = await botAndThread(cmd, parsed);
        assertBotMayUseThread(bot, threadId, flags);
        // The bot's own threads keep the "<bot> · " prefix; a thread renamed with --any-thread does not get it.
        const own = readThreadLog(bot).some((r) => r.threadId === threadId);
        // No connect() first: rename refuses an empty title before the session is read.
        const renamed = await worker.organize.rename(threadId, own && values.title?.trim() ? botTitle(bot, values.title) : values.title);
        printJson({ ok: true, threadId, ...renamed });
        break;
      }
      case "fork": {
        // --run is the watcher's yes/no flag; a run id given that way would be silently dropped.
        if (flags.run) fail("fork takes the run as --from-run <runId>");
        const { bot, worker, threadId } = await botAndThread(cmd, parsed);
        assertBotMayUseThread(bot, threadId, flags);
        await worker.connect();
        const source = await worker.threads.get(threadId);
        const forked = await worker.organize.fork({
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
            instanceId: source?.instanceId ?? logged?.instanceId,
            model: source?.model ?? logged?.model,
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
        const { bot, worker, threadId } = await botAndThread(cmd, parsed);
        assertBotMayUseThread(bot, threadId, flags);
        if (!values.model) fail("model requires --model <id> (and --instance <id> to change provider)");
        await worker.connect();
        let instanceId = values.instance;
        if (!instanceId) {
          instanceId = await worker.models.instanceOf(threadId);
          if (!instanceId) fail("Could not read the thread's provider instance; pass --instance <id>");
        }
        const { modelSelection, warnings } = await worker.models.validate({
          instanceId,
          model: values.model,
          effort: values.effort,
        });
        const result = await worker.models.set({ threadId, modelSelection });
        printJson({ ok: true, threadId, ...result, ...(warnings?.length ? { warnings } : {}) });
        break;
      }
      case "answer": {
        const { bot, worker, threadId } = await botAndThread(cmd, parsed);
        assertBotMayUseThread(bot, threadId, flags);
        await worker.connect();
        const result = await worker.requests.answer({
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
        const { bot, worker, threadId } = await botAndThread(cmd, parsed);
        assertBotMayUseThread(bot, threadId, flags);
        await worker.connect();
        const result = await worker.requests.approve({
          threadId,
          requestId: values.request,
          decision: values.decision,
        });
        recordAnsweredRequest(bot, threadId, result.requestId, "approve");
        printJson({ ok: true, threadId, ...result });
        break;
      }
      case "usage": {
        const summary = await workerFor(values.bot).usage.read();
        printJson({ ok: true, ...summary });
        break;
      }
      default:
        fail(`Unknown command "${cmd}"`, 1, { help: commandHelp() });
    }
  } catch (e) {
    // A launch that failed after grokbot-dispatcher prepared a worktree: name it and how to retry into it.
    const prepared = e?.preparedWorktree ?? {};
    if (e?.code === "t3-auth") {
      // Name the bot whose token was refused (the client code doesn't know it).
      if (values.bot) e.message = e.message.replace("--bot <name>", `--bot ${values.bot}`);
      fail(e, 1, { code: "auth-required", ...prepared });
    }
    const known = ["already-answered", "not-limited", "no-reset-time", "unsupported-capability", "unknown-backend"].includes(e?.code);
    fail(e, 1, { ...(known ? { code: e.code } : {}), ...prepared });
  }
}

main();
