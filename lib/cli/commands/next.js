import { withDownloads } from "../../attachment-download.js";
import { redactedError } from "../../redact.js";
import { dryRunFailure, makeProblem } from "../launch/check.js";
import { launchOutputOf, runStages } from "../launch/pipeline.js";
import { STAGES } from "../launch/stages/index.js";
import { stage as resolve } from "../next/resolve.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `next --bot <id> --thread <finished id> --title <text> (--prompt <text> | --prompt - | --prompt-file <path>)
     [--branch <name>] [--pr <n>] [--attach <path|https-url>]... [launch flags...] [--dry-run] [--despite-takeover]
     Settle a finished thread and launch the next one: its project, instance (else as launch), model, worktree
     and branch unless given (a different --branch, or --pr, gets a worktree of the same repository, the
     finished thread settled first; --pr without --branch is the branch pr-<n>, the thread's own when it
     worked on that PR). --attach goes to the next thread's first message, as launch's. With --model auto
     --difficulty <1-5> and no --instance, picks instance, model and effort from usage pacing instead of reusing
     the finished thread's. --dry-run checks everything without settling, recreating, or launching.
     --fast / --no-fast, --ultracode / --no-ultracode, --no-pause and --force work as on launch.`;

/**
 * `deps.launch` (tests): the launch as one call in place of the launch stages, given what `launch` would be given and
 * the deps next passes it. The resolve stage still makes the launch's context first (its worker for the selected
 * backend), which the stub does not use.
 */
function launchBy(launch) {
  const step = async (ctx) => ({ output: await launch({ positional: ["launch"], values: ctx.values, flags: ctx.flags, lists: ctx.lists }, "launch", ctx.next.launchDeps) });
  return { name: "launch", run: step, dryRun: step };
}

/** A real next once its stages ran: the finished thread settled unless it was already, or its successor is held. */
async function finishNext(ctx, launched) {
  const { threadId, settle, notes, workspace, worktreeRecreated } = ctx.next;
  let { settled } = ctx.next;
  const warnings = [...(launched.warnings ?? []), ...notes];
  // Never settle the finished thread while its successor is still held/queued.
  if (!settled && !launched?.held) {
    try {
      settled = await settle();
    } catch (e) {
      // Taken over during the launch: left as it is for the user (handback, then settle it).
      warnings.push(
        e?.code === "session-taken-over"
          ? `launched, but the user has taken thread ${threadId} over, so it was not settled: settle it after handback`
          : `launched, but thread ${threadId} could not be settled: ${redactedError(e)}`,
      );
    }
  }
  return {
    ...launched,
    settledThreadId: settled ? threadId : null,
    ...(settled ? { settle: settled } : {}),
    ...(workspace ? { reused: workspace } : {}),
    ...(worktreeRecreated ? { worktreeRecreated } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
}

/** `next --dry-run`'s report: next's own problems, then the launch's, or what the launch would do and what next would settle. */
function dryRunReport(ctx, launched) {
  const { problems, notes, wouldSettle, workspace } = ctx.next;
  const allProblems = [...problems, ...(Array.isArray(launched?.problems) ? launched.problems : [])];
  const warnings = [...(launched?.warnings ?? []), ...notes];
  const extra = { ...(wouldSettle ? { wouldSettle } : {}), ...(workspace ? { reused: workspace } : {}) };
  if (allProblems.length || launched?.ok === false) {
    if (!allProblems.length && launched?.error) {
      allProblems.push(makeProblem("launch", launched.error, launched.hint ?? "Fix the launch flags and try again.", { code: launched.code }));
    }
    return dryRunFailure(allProblems, warnings, extra);
  }
  return { ...launched, ok: true, dryRun: true, ...extra, ...(warnings.length ? { warnings } : {}) };
}

/**
 * `next --bot <id> --thread <finished id> --title <text> (--prompt <text> | --prompt-file <path>) [launch flags...] [--dry-run]`:
 * settle a finished thread and launch the next one in one call. Its `resolve` stage (lib/cli/next/resolve.js) finds
 * the finished thread and makes the launch's flags from it; then the launch stages (lib/cli/launch/stages/,
 * `deps.stages` a test's) run on what it left. Left out, the project, instance and model are the finished thread's, and
 * so is the workspace: its worktree and branch, or with a different `--branch` or a `--pr`, that branch in a worktree of
 * the same repository (the finished thread is settled first, so its worktree is free to reuse). `--attach` goes to the
 * launch. Any workspace flag of its own (`--local`, `--worktree`, `--repo-path`, `--worktree-path`) is launch's as given.
 * The launch goes first otherwise, so a launch that fails leaves the finished thread as it was. A finished thread's
 * worktree folder that is gone is made again on its branch first (`worktreeRecreated`); with a new branch only its
 * repository is needed, so it is not. With `--dry-run`, nothing is settled, recreated, or launched.
 * A finished thread the user has taken over is refused (code session-taken-over, lib/state/thread-access.js): next
 * would settle it and launch into its worktree under them. `--despite-takeover` goes ahead anyway.
 */
export async function run(parsed, _cmd, deps = {}) {
  const { values, flags, lists } = parsed;
  const dryRun = Boolean(flags["dry-run"]);
  const stages = [resolve, ...(deps.launch ? [launchBy(deps.launch)] : (deps.stages ?? STAGES))];
  // What `--attach <https:// URL>` downloaded is removed when the command ends, whatever happens.
  return withDownloads(async (downloads) => {
    const ctx = { values, flags, lists, deps, downloads };
    let launched;
    try {
      launched = launchOutputOf(await runStages(ctx, { stages, dryRun }));
    } catch (e) {
      // Before the resolve stage was done: next's own refusal, as it is.
      if (!ctx.next) throw e;
      if (!dryRun) {
        if (ctx.next.settled) e.message = `${e.message} (thread ${ctx.next.threadId} was settled before the launch)`;
        throw e;
      }
      ctx.next.problems.push(makeProblem("launch", redactedError(e), e.hint ?? "Fix the launch flags and try again.", { code: e.code }));
      launched = null;
    }
    return dryRun ? dryRunReport(ctx, launched) : await finishNext(ctx, launched);
  });
}
