import { inspectAttachmentPaths, summarizeAttachments } from "../../attachment-files.js";
import { fail } from "../output.js";
import { withPreparedWorktree } from "../../worktree/prepared.js";
import { readPromptForCommand, resolveRuntimeMode } from "../flag-values.js";
import { appendThreadRecord } from "../../thread-log.js";
import { consumeWorktreeClaim } from "../../worktree-claims.js";
import { parseTimeoutSec } from "../../timeouts.js";
import { expandHome } from "../../paths.js";
import { botTitle } from "../../thread-title.js";
import { beginWait, recordSentMessage } from "../../sent-log.js";
import { parsePauseAt } from "../../usage/pause/policy.js";
import { WAIT_MARK_SLACK_MS, recordCreatedThread, waitAndRecord, workerFor } from "../helpers.js";

/** `launch --bot --project --instance --model --title (--prompt | --prompt-file) ...`: a new thread with its first turn. */
export async function run({ values, flags, lists }) {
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
  const attachments = inspectAttachmentPaths(lists.attach ?? []);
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
  return launchOut;
}
