#!/usr/bin/env node
import { parseArgv, commandHelp } from "../lib/parse-args.js";
import { printJson, fail } from "../lib/output.js";
import { ensureBotToken } from "../lib/auth.js";
import { resolveToken } from "../lib/token-pick.js";
import { getShellSnapshot, getThreadSnapshot, resolveProject } from "../lib/t3-client.js";
import { readModelManifest } from "../lib/config.js";
import { validateModelSelection } from "../lib/manifest.js";
import {
  buildLaunchPayload,
  launchThreadOverWs,
  readPromptForCommand,
  resolveRuntimeMode,
  workspaceStrategyFromFlags,
} from "../lib/launch.js";
import { appendThreadRecord, readThreadLog } from "../lib/thread-log.js";
import { consumeWorktreeClaim } from "../lib/worktree-claims.js";
import { assertBotMayUseThread } from "../lib/thread-access.js";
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
import { ensureWatcherRunning, runWatcher, stopWatcher, watcherStatus } from "../lib/watcher.js";
import { runNotifyCommand } from "../lib/commands/notify-cmd.js";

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
]);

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
        const merged = log.map((rec) => {
          const live = byId.get(rec.threadId);
          return {
            ...rec,
            status: live?.status ?? "unknown",
            liveTitle: live?.title ?? null,
          };
        });
        printJson({ ok: true, bot: botName, threads: merged });
        break;
      }
      case "thread": {
        const threadId = parsed.positional[1];
        if (!threadId) fail("thread requires <id>");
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
        const title = values.title;
        if (!bot || !project || !instanceId || !model || !title) {
          fail("launch requires --bot --project --instance --model --title");
        }
        const promptText = readPromptForCommand(values, "launch");
        const manifest = readModelManifest();
        const validation = validateModelSelection({
          manifest,
          instanceId,
          model,
          effort: values.effort,
        });
        const { modelSelection, warnings: modelWarnings } = validation;
        const runtimeMode = resolveRuntimeMode(values, flags);
        if (flags.local && flags.worktree) {
          fail("use only one of --local or --worktree");
        }

        let worktreeInfo = null;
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
              },
              { token: wtToken },
            );
            worktreeInfo = { path: wt.path, branch: wt.branch };
          } else {
            fail("--worktree requires --repo-path or both --worktree-path and --branch");
          }
        }

        const { token } = await resolveToken({ botName: bot });
        const shell = await getShellSnapshot(token);
        const proj = resolveProject(shell, project);

        let launchBranch = worktreeInfo?.branch ?? null;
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

        const workspaceStrategy = workspaceStrategyFromFlags(flags, worktreeInfo, launchBranch);

        const payload = buildLaunchPayload({
          projectId: proj.id,
          title,
          modelSelection,
          runtimeMode,
          workspaceStrategy,
          promptText,
        });

        const launched = await launchThreadOverWs(token, payload);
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
          createdAt: new Date().toISOString(),
        });
        if (worktreeInfo?.path) {
          consumeWorktreeClaim(bot, worktreeInfo.path);
        }

        const launchOut = {
          ok: true,
          threadId: launched.threadId,
          resumed: launched.resumed,
          projectId: proj.id,
          workspaceStrategy,
          ...(modelWarnings?.length ? { warnings: modelWarnings } : {}),
        };
        if (flags.wait) {
          try {
            const timeoutSec = parseTimeoutSec(values.timeout);
            launchOut.turn = await waitForThreadSettled(token, launched.threadId, { timeoutSec });
          } catch (e) {
            launchOut.wait = { ok: false, error: e.message };
          }
        }
        printJson(launchOut);
        break;
      }
      case "compact": {
        const bot = values.bot;
        const threadId = values.thread;
        if (!bot || !threadId) fail("compact requires --bot <name> and --thread <id>");
        assertBotMayUseThread(bot, threadId, flags);
        const { token } = await resolveToken({ botName: bot });
        const result = await compactThreadContext(token, threadId, {
          wait: Boolean(flags.wait),
          timeoutRaw: values.timeout,
        });
        printJson(result);
        break;
      }
      case "send": {
        const bot = values.bot;
        const threadId = values.thread;
        if (!bot || !threadId) fail("send requires --bot <name> and --thread <id>");
        assertBotMayUseThread(bot, threadId, flags);
        const promptText = readPromptForCommand(values, "send");
        const { token } = await resolveToken({ botName: bot });
        const sent = await sendThreadFollowUp(token, threadId, promptText);
        const out = { ok: true, threadId, ...sent };
        if (flags.wait) {
          try {
            const timeoutSec = parseTimeoutSec(values.timeout);
            out.turn = await waitForThreadSettled(token, threadId, { timeoutSec });
          } catch (e) {
            out.wait = { ok: false, error: e.message };
          }
        }
        printJson(out);
        break;
      }
      case "interrupt": {
        const bot = values.bot;
        const threadId = values.thread;
        if (!bot || !threadId) fail("interrupt requires --bot <name> and --thread <id>");
        assertBotMayUseThread(bot, threadId, flags);
        const { token } = await resolveToken({ botName: bot });
        const result = await interruptThreadTurn(token, threadId);
        printJson({ ok: true, threadId, ...result });
        break;
      }
      case "stop": {
        const bot = values.bot;
        const threadId = values.thread;
        if (!bot || !threadId) fail("stop requires --bot <name> and --thread <id>");
        assertBotMayUseThread(bot, threadId, flags);
        const { token } = await resolveToken({ botName: bot });
        const result = await stopThreadProviderSessions(token, threadId);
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
    fail(e);
  }
}

main();
