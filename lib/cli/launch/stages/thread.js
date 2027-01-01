import { existsSync } from "node:fs";
import path from "node:path";
import { redactedError } from "../../../redact.js";
import { POLICY_PATH } from "../../../repo/verify-policy.js";
import { withReviewLoop } from "../../../usage/review.js";
import { withPreparedWorktree } from "../../../worktree/prepared.js";
import { makeProblem } from "../check.js";
import { ambiguousWorkspace, classifyWorktreeCheck, defaultWorktreeFix } from "../dry-run.js";
import { problem } from "../result.js";

/** The workspace the thread runs in: the worktree (`worktreeInfo`), or the project's checkout, on `--branch` if given. */
const workspaceOf = ({ flags, values, worktreeInfo }) =>
  flags.worktree ? { type: "worktree", path: worktreeInfo?.path, branch: worktreeInfo?.branch } : { type: "local", ...(values.branch ? { branch: values.branch, base: values.base } : {}) };

/** The prompt with the review loop, told of the repository's verification policy when the worktree has one. */
const reviewedPrompt = (promptText, { worktreeInfo }) => withReviewLoop(promptText, { verifyPolicy: Boolean(worktreeInfo?.path) && existsSync(path.join(worktreeInfo.path, POLICY_PATH)) });

/** The thread made with its first turn (`turns.launch`). Its patch: `launched`, what the backend answered. */
async function run(ctx) {
  const { worker, project, title, modelSelection, parsed, parentThreadId, flags, reviewer, attachments, cleanup, preparedWorktree, keyFailed } = ctx;
  const { runtimeMode, promptText } = parsed;
  try {
    const launched = await worker.turns.launch({
      project,
      title,
      modelSelection,
      runtimeMode,
      ...(parentThreadId ? { parentThreadId } : {}),
      workspace: workspaceOf(ctx),
      prompt: reviewer ? reviewedPrompt(promptText, ctx) : promptText,
      attachments,
      ...(flags["remote-control"] ? { remoteControl: true } : {}),
      // A launch whose answer is lost may still have made the thread on the worktree grokbot-dispatcher prepared.
      ...(preparedWorktree ? { recoverOnWorktree: preparedWorktree.path } : {}),
    });
    return { launched };
  } catch (e) {
    keyFailed(e);
    return problem(preparedWorktree ? withPreparedWorktree(e, preparedWorktree) : e);
  } finally {
    // Uploaded (or refused): the downloaded copies are not needed for the rest of the launch, which may wait for a turn.
    cleanup();
  }
}

/**
 * `--dry-run`: the backend's own checks of the launch (`turns.launch` with `dryRun`: attachments, prompt size, runtime
 * mode, workspace), once it is connected and the project and workspace are known; its checks that don't need those
 * still run when they failed (`workspaceResolved`, `runtimeValid`), so every problem comes back at once. Its patch:
 * `launched`, what the backend answered.
 */
async function dryRun(ctx) {
  const { worker, project, title, modelSelection, instanceId, model, parsed, parentThreadId, values, flags, worktreeInfo, reviewer, attachments, connected, resolvedProject, found } = ctx;
  const workspaceResolved =
    !ambiguousWorkspace(ctx) &&
    parsed.branchValid !== false &&
    (!flags.worktree || Boolean(worktreeInfo)) &&
    !(values.base !== undefined && !flags.worktree && !values.branch);
  if (!connected || (worker.supports("projects") && !(resolvedProject && parsed.runtimeValid && workspaceResolved))) return { launched: null };
  try {
    const launched = await worker.turns.launch({
      project: resolvedProject?.id ?? project,
      title: title ?? values.title?.trim() ?? "",
      modelSelection: modelSelection ?? { instanceId: instanceId ?? "", model: model ?? "" },
      runtimeMode: parsed.runtimeMode,
      ...(parentThreadId ? { parentThreadId } : {}),
      workspace: workspaceOf(ctx),
      prompt: reviewer && parsed.promptText ? reviewedPrompt(parsed.promptText, ctx) : (parsed.promptText ?? ""),
      attachments,
      ...(flags["remote-control"] ? { remoteControl: true } : {}),
      dryRun: true,
      workspaceResolved,
      runtimeValid: parsed.runtimeValid,
    });
    if (launched?.warnings?.length) found.warnings.push(...launched.warnings);
    return { launched };
  } catch (e) {
    const refusals = Array.isArray(e?.problems) && e.problems.length ? e.problems : null;
    if (refusals) for (const p of refusals) found.problems.push(makeProblem(p.check ?? "backend", p.error, p.fix ?? defaultWorktreeFix(e), { code: p.code, worktreePath: p.worktreePath }));
    else found.problems.push(makeProblem(classifyWorktreeCheck(e), redactedError(e), defaultWorktreeFix(e), { code: e.code, worktreePath: e.worktreePath }));
    return { launched: null };
  }
}

export const stage = { name: "thread", run, dryRun };
