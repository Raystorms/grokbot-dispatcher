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
  readPromptSync,
  resolveRuntimeMode,
  workspaceStrategyFromFlags,
} from "../lib/launch.js";
import { appendThreadRecord, readThreadLog } from "../lib/thread-log.js";
import { readUsageFromCaches } from "../lib/usage.js";
import { runWorktreeCommand } from "../lib/commands/worktree-cmd.js";
import { expandHome } from "../lib/paths.js";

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

  try {
    switch (cmd) {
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
        const result = runWorktreeCommand({
          botName: bot,
          repoPath,
          branch: values.branch,
        });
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
        const promptText = readPromptSync(values);
        const manifest = readModelManifest();
        const { modelSelection } = validateModelSelection({
          manifest,
          instanceId,
          model,
          effort: values.effort,
        });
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
            const wt = runWorktreeCommand({
              botName: bot,
              repoPath: values["repo-path"],
              branch: values.branch,
            });
            worktreeInfo = { path: wt.path, branch: wt.branch };
          } else {
            fail("--worktree requires --repo-path or both --worktree-path and --branch");
          }
        }

        const workspaceStrategy = workspaceStrategyFromFlags(flags, worktreeInfo);
        const { token } = await resolveToken({ botName: bot });
        const shell = await getShellSnapshot(token);
        const proj = resolveProject(shell, project);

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
          branch: worktreeInfo?.branch,
          title,
          createdAt: new Date().toISOString(),
        });

        printJson({
          ok: true,
          threadId: launched.threadId,
          resumed: launched.resumed,
          projectId: proj.id,
          workspaceStrategy,
        });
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
