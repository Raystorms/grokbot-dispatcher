import { inspectAttachmentPaths, summarizeAttachments } from "../../attachment-files.js";
import { fail } from "../output.js";
import { withPreparedWorktree } from "../../worktree/prepared.js";
import { assertWorktreeOnBranch } from "../../worktree/git-runner.js";
import { readPromptForCommand, resolveRuntimeMode } from "../flag-values.js";
import { upsertThread } from "../../state/thread-store.js";
import { consumeWorktreeClaim } from "../../state/worktree-claims.js";
import { parseTimeoutSec } from "../../timeouts.js";
import { expandHome } from "../../paths.js";
import { botTitle, titleNameFor } from "../../thread-title.js";
import { botDisplayName } from "../../state/bots.js";
import { beginWait, recordSentMessage } from "../../state/sent-log.js";
import { parsePauseAt } from "../../usage/pause/policy.js";
import { parseGroupName } from "../../wake/group.js";
import { attachmentsDigest, claimKey, commandDigest, failKey, finishKey, noteKey, parseCommandKey, unfinishedKeyError } from "../../state/command-keys.js";
import { WAIT_MARK_SLACK_MS, recordCreatedThread, waitAndRecord, workerFor } from "../helpers.js";

/** The branch fields of a prepared worktree or a switched project checkout, for the launch output. */
function checkoutOf({ branch, base, baseSha, headSha, fastForwarded, baseIgnored, baseIgnoredReason }) {
  return {
    branch,
    base,
    baseSha,
    headSha,
    fastForwarded,
    ...(baseIgnored ? { baseIgnored, baseIgnoredReason } : {}),
  };
}

/**
 * `launch --bot <id> --model --title (--prompt | --prompt-file) ...` plus the options the backend needs
 * (`turns.launchOptions`; t3: --project --instance): a new thread with its first turn, titled
 * "<display name> · <title>" (the bot needs a display name: `--bot-name`, kept in bots.json).
 */
export async function run({ values, flags, lists }) {
  const bot = values.bot;
  const project = values.project;
  const instanceId = values.instance;
  const model = values.model;
  const worker = workerFor(bot);
  const { required = [], optional = [] } = await worker.turns.launchOptions();
  const needed = ["bot", ...required, "model", "title"];
  // A backend's own launch flags: only the backends that take one (t3 takes none).
  if (flags["remote-control"] && !optional.includes("remote-control")) {
    fail(`--remote-control is not an option of the "${worker.backend}" backend`);
  }
  // As given (a title must be more than blanks); the backend checks what the values name.
  if (needed.some((name) => (name === "title" ? !values.title?.trim() : !values[name]))) {
    fail(`launch requires ${needed.map((name) => `--${name}`).join(" ")}`);
  }
  const title = botTitle(titleNameFor(bot, botDisplayName(bot)), values.title);
  const promptText = readPromptForCommand(values, "launch");
  // Checked before anything is created (worktree, branch, thread): a bad path fails the command.
  const attachments = inspectAttachmentPaths(lists.attach ?? []);
  const validation = await worker.models.validate({ instanceId, model, effort: values.effort });
  const { modelSelection, warnings: modelWarnings } = validation;
  const runtimeMode = resolveRuntimeMode(values, flags);
  // Low-usage pause threshold for this thread (null = off even if the bot has a default).
  const pauseAt = values["pause-at"] !== undefined ? parsePauseAt(values["pause-at"]) : undefined;
  // Its wake group (lib/wake/group.js): checked before anything is created.
  const group = values.group !== undefined ? parseGroupName(values.group) : undefined;
  const key = values.key !== undefined ? parseCommandKey(values.key) : null;
  if (flags.local && flags.worktree) {
    fail("use only one of --local or --worktree");
  }
  if (flags["skip-lfs"] && !(flags.worktree && values["repo-path"])) {
    fail("--skip-lfs needs --worktree with --repo-path (grokbot-dispatcher prepares that worktree without LFS content)");
  }
  if (values["worktree-path"] && values["repo-path"]) {
    fail("use only one of --worktree-path (a worktree you prepared) or --repo-path (grokbot-dispatcher prepares one)");
  }
  if (values.base !== undefined) {
    if (values["worktree-path"]) fail("--base can't be used with --worktree-path: that worktree is used as it is");
    if (!flags.worktree && !values.branch) fail("--base needs --branch with --local (or --worktree --repo-path)");
  }

  // Checked before a --key is claimed (a usage error must not leave it claimed).
  if (flags.worktree && !(values["worktree-path"] && values.branch) && !values["repo-path"]) {
    fail("--worktree requires --repo-path or both --worktree-path and --branch");
  }
  // With --key, a retry of a launch whose reply was lost gets the first one's output (`replayed: true`), before any
  // worktree is prepared (lib/state/command-keys.js).
  if (key) {
    // Every flag that shapes the thread: a retry with any of them changed is refused, not replayed.
    const digest = commandDigest("launch", {
      project: project ?? null,
      instanceId: instanceId ?? null,
      model,
      effort: values.effort ?? null,
      // As given: the display name it is decorated with may change between the attempts.
      title: values.title.trim(),
      prompt: promptText,
      workspace: flags.worktree ? "worktree" : "local",
      repoPath: values["repo-path"] ?? null,
      worktreePath: values["worktree-path"] ?? null,
      branch: values.branch ?? null,
      base: values.base ?? null,
      skipLfs: Boolean(flags["skip-lfs"]),
      remoteControl: Boolean(flags["remote-control"]),
      runtimeMode: runtimeMode ?? null,
      pauseAt: pauseAt === undefined ? "default" : pauseAt,
      group: group ?? null,
      attachments: attachmentsDigest(attachments),
    });
    const claim = claimKey({ bot, key, command: "launch", digest });
    if (claim.replay) return { ...claim.replay, replayed: true };
    if (claim.unsure) {
      // The thread was made, but its launch never finished (recording it, say): name it rather than replay a thread
      // the watcher may not track.
      const made = claim.unsure.threadId;
      throw unfinishedKeyError(
        key,
        made
          ? `Thread ${made} was made, but the launch did not finish recording it: run thread --bot ${bot} --thread ${made} --any-thread to look at it before launching again with a new key.`
          : `Run threads --bot ${bot} and look for "${title}" before launching again with a new key.`,
      );
    }
  }
  /** A failure before the thread exists frees the key; one after the request went out leaves the retry to look. */
  const keyFailed = (e) => {
    if (key) failKey(bot, key, e);
  };

  let worktreeInfo = null;
  /** Set once grokbot-dispatcher made or switched a worktree, so a failure before the thread exists names it. */
  let preparedWorktree = null;
  /** What grokbot-dispatcher did to the branch (worktree prepared, or project checkout switched). */
  let checkout = null;
  if (flags.worktree) {
    try {
      if (values["worktree-path"] && values.branch) {
        const wtPath = expandHome(values["worktree-path"]);
        // T3 records the branch with the thread, so the tree must really be on it; checked before T3 is asked anything.
        assertWorktreeOnBranch(wtPath, values.branch);
        worktreeInfo = { path: wtPath, branch: values.branch };
      } else if (values["repo-path"]) {
        await worker.connect();
        const wt = await worker.worktrees.prepare({
          botId: bot,
          repoPath: values["repo-path"],
          branch: values.branch,
          base: values.base,
          skipLfs: Boolean(flags["skip-lfs"]),
        });
        worktreeInfo = { path: wt.path, branch: wt.branch, skipLfs: Boolean(wt.skipLfs) };
        preparedWorktree = worktreeInfo;
        checkout = checkoutOf(wt);
      }
    } catch (e) {
      keyFailed(e);
      throw e;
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
        : { type: "local", ...(values.branch ? { branch: values.branch, base: values.base } : {}) },
      prompt: promptText,
      attachments,
      ...(flags["remote-control"] ? { remoteControl: true } : {}),
      // A launch whose answer is lost may still have made the thread on the worktree grokbot-dispatcher prepared.
      ...(preparedWorktree ? { recoverOnWorktree: preparedWorktree.path } : {}),
    });
  } catch (e) {
    keyFailed(e);
    if (!preparedWorktree) throw e;
    throw withPreparedWorktree(e, preparedWorktree);
  }
  // The thread exists: noted, so a retry after a failure below (recording it, which exits) can name it.
  if (key) noteKey(bot, key, { threadId: launched.threadId });
  const recoveredLaunchWarning = launched.recovered?.warning ?? null;
  if (launched.checkout) checkout = checkoutOf({ branch: launched.branch, ...launched.checkout });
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
    upsertThread({
      bot,
      threadId: launched.threadId,
      backend: worker.backend,
      projectId: launched.projectId,
      projectTitle: launched.projectTitle,
      instanceId,
      model: modelSelection.model,
      workspace: flags.worktree ? "worktree" : "local",
      worktreePath: worktreeInfo?.path,
      branch: launched.branch,
      title,
      ...(typeof launched.session?.sessionId === "string" ? { sessionId: launched.session.sessionId } : {}),
      ...(pauseAt !== undefined ? { pauseAt } : {}),
      ...(group ? { group } : {}),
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
    // A CLI session: which one it is and the CLI's own command that opens it (`open`).
    ...(launched.session ? { session: launched.session } : {}),
    ...(pauseAt !== undefined ? { pauseAt } : {}),
    ...(group ? { group } : {}),
    ...(worktreeInfo?.skipLfs ? { skipLfs: true } : {}),
    ...(checkout ? { checkout } : {}),
    ...(launched.attachments.length ? { attachments: summarizeAttachments(launched.attachments) } : {}),
    ...(recoveredLaunchWarning ? { recoveredFromLostReply: true } : {}),
    ...(modelWarnings?.length || recoveredLaunchWarning
      ? { warnings: [...(modelWarnings ?? []), ...(recoveredLaunchWarning ? [recoveredLaunchWarning] : [])] }
      : {}),
  };
  // What a retry with the same key gets back (without the `--wait` turn: a replay never waits).
  if (key) finishKey(bot, key, { ...launchOut });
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
