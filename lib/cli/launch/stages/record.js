import { modelToggles } from "../../../model-toggles.js";
import { summarizeAttachments } from "../../../attachment-files.js";
import { FALLBACK_RUNTIME_MODE } from "../../../backend/default.js";
import { finishKey, noteKey } from "../../../state/command-keys.js";
import { beginWait, recordSentMessage } from "../../../state/sent-log.js";
import { upsertThread } from "../../../state/thread-store.js";
import { dropWorkerCheckout } from "../../../state/worker-checkouts.js";
import { consumeWorktreeClaim } from "../../../state/worktree-claims.js";
import { WAIT_MARK_SLACK_MS, recordCreatedThread, waitAndRecord } from "../../helpers.js";
import { checkoutOf } from "../checkout.js";
import { dryRunOutput } from "../dry-run.js";
import { finish } from "../result.js";

/** The new thread kept in the thread store, with its first message as the bot's. */
function recordThread({ bot, worker, instanceId, modelSelection, flags, worktreeInfo, title, ownPause, parsed }, launched) {
  const { group } = parsed;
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
      base: worktreeInfo?.base,
      title,
      ...(typeof launched.session?.sessionId === "string" ? { sessionId: launched.session.sessionId } : {}),
      ...ownPause,
      ...(group ? { group } : {}),
      // The keep-open mark (lib/sessions/thread-actions.js keepOpenThread): the watcher unsettles it after its backend settles it.
      ...(flags["keep-open"] ? { keepOpen: true } : {}),
      createdAt: new Date().toISOString(),
    });
    recordSentMessage(bot, launched.threadId, launched.messageId);
    // Also one named by its path (`--worktree-path`), which no preparing took from the worker that had it.
    if (worktreeInfo?.path) dropWorkerCheckout(worktreeInfo.path);
  });
}

/** Usage-paced pick (`--model auto --difficulty <1-5>`): the chosen model, effort, one-line reason and runner-up. */
const pickOut = (picked, modelSelection, effort) => ({
  model: modelSelection.model,
  ...(effort ? { effort } : {}),
  reason: picked.reason,
  pick: {
    difficulty: picked.difficulty,
    instance: picked.instance,
    model: picked.model,
    ...(picked.effort ? { effort: picked.effort } : {}),
    reason: picked.reason,
    ...(picked.forced ? { forced: true } : {}),
    ...(picked.tieBreak ? { tieBreak: picked.tieBreak } : {}),
    ...(typeof picked.workingThreads === "number" ? { workingThreads: picked.workingThreads } : {}),
    ...(picked.fallback ? { fallback: true } : {}),
    runnerUp: picked.runnerUp,
  },
});

/** The launch's output (without a `--wait` turn), what a retry with the same key gets back. */
function launchOutput(ctx, { launched, checkout, recoveredLaunchWarning }) {
  const { instanceId, instanceFrom, picked, modelSelection, effort, ownPause, parsed, flags, reviewer, savedWork, worktreeInfo, worktreeRecreated, modelWarnings, worktreeWarnings } = ctx;
  const { noPause, group, runtimeMode } = parsed;
  const launchWarnings = [...(modelWarnings ?? []), ...worktreeWarnings, ...(launched.warnings ?? []), ...(recoveredLaunchWarning ? [recoveredLaunchWarning] : [])];
  return {
    ok: true,
    threadId: launched.threadId,
    resumed: launched.resumed,
    projectId: launched.projectId,
    workspaceStrategy: launched.workspaceStrategy,
    // An instance that was left out and filled in: which, and from where (`default`, `recent` or `auto`).
    ...(instanceFrom ? { instance: instanceId, instanceFrom } : picked ? { instance: instanceId } : {}),
    ...(picked ? pickOut(picked, modelSelection, effort) : {}),
    ...modelToggles(flags),
    // A CLI session: which one it is and the CLI's own command that opens it (`open`).
    ...(launched.session ? { session: launched.session } : {}),
    ...ownPause,
    ...(noPause ? { noPause } : {}),
    ...(group ? { group } : {}),
    ...(flags["keep-open"] ? { keepOpen: true } : {}),
    // The review loop appended to the prompt, and the reviewer it names.
    ...(reviewer ? { review: reviewer } : {}),
    // The unfinished work of an earlier thread on this task, which the prompt tells the thread how to take.
    ...(savedWork ? { savedWork } : {}),
    ...(worktreeInfo?.skipLfs ? { skipLfs: true } : {}),
    ...(checkout ? { checkout } : {}),
    ...(worktreeRecreated ? { worktreeRecreated } : {}),
    ...(launched.attachments.length ? { attachments: summarizeAttachments(launched.attachments) } : {}),
    // The mode the thread runs in (`runtimeFrom`: --runtime, the launching thread's, T3's settings or the fallback), as the provider runs it.
    runtimeMode: launched.runtimeMode ?? runtimeMode ?? FALLBACK_RUNTIME_MODE,
    runtimeFrom: launched.runtimeFrom ?? (runtimeMode ? "flag" : "default"),
    ...(recoveredLaunchWarning ? { recoveredFromLostReply: true } : {}),
    ...(launchWarnings.length ? { warnings: launchWarnings } : {}),
  };
}

/**
 * The thread exists: noted under the key, kept in the thread store (before which a `--wait` mark is set, so the
 * watcher can't wake the bot for the run it waits on), its worktree claim used, and the output built and kept under
 * the key; then the `--wait` turn. Its patch: `output`, what launch returns.
 */
async function run(ctx) {
  const { bot, worker, flags, parsed, launched, worktreeInfo, track } = ctx;
  // Noted, so a retry after a failure below (recording it, which exits) can name it.
  track((k) => noteKey(bot, k, { threadId: launched.threadId }));
  const recoveredLaunchWarning = launched.recovered?.warning ?? null;
  const checkout = launched.checkout ? checkoutOf({ branch: launched.branch, ...launched.checkout }) : ctx.checkout;
  const waitSec = flags.wait ? parsed.waitSec : null;
  let launchWaitError = null;
  if (waitSec !== null) {
    try {
      beginWait(bot, launched.threadId, Date.now() + waitSec * 1000 + WAIT_MARK_SLACK_MS);
    } catch (e) {
      launchWaitError = e.message;
    }
  }
  recordThread(ctx, launched);
  if (worktreeInfo?.path) {
    try {
      consumeWorktreeClaim(bot, worktreeInfo.path);
    } catch {
      /* the claim expires on its own */
    }
  }
  const output = launchOutput(ctx, { launched, checkout, recoveredLaunchWarning });
  // What a retry with the same key gets back (without the `--wait` turn: a replay never waits).
  track((k) => finishKey(bot, k, { ...output }));
  if (launchWaitError) {
    output.wait = { ok: false, error: launchWaitError };
  } else if (waitSec !== null) {
    try {
      output.turn = await waitAndRecord(worker, launched.threadId, waitSec);
    } catch (e) {
      output.wait = { ok: false, error: e.message };
    }
  }
  return { output };
}

/** `--dry-run`: the report of what the dry run found (lib/cli/launch/dry-run.js), what it ends with. */
const dryRun = (ctx) => finish(dryRunOutput(ctx));

export const stage = { name: "record", run, dryRun };
