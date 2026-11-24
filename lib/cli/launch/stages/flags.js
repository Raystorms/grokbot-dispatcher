import { resolveAttachments, validateAttachmentInputs } from "../../../attachment-download.js";
import { redactedError } from "../../../redact.js";
import { botDisplayName } from "../../../state/bots.js";
import { botTitle, titleNameFor } from "../../../thread-title.js";
import { checkLaunchFlags, launchProblemsError, makeProblem, modelErrorCheck, modelErrorFix } from "../check.js";
import { runLaunchDryRun } from "../dry-run.js";
import { finish, problem } from "../result.js";

/** The flag checks (lib/cli/launch/check.js) for this launch. */
const checkFlags = ({ worker, values, flags, lists, dryRun, deps }) => checkLaunchFlags({ worker, values, flags, lists, dryRun, settings: deps.settings });

/** The thread's title, "<display name> · <title>"; a bot without a display name is a problem. */
function titleOf(bot, values, problems) {
  try {
    return botTitle(titleNameFor(bot, botDisplayName(bot)), values.title);
  } catch (e) {
    problems.push(makeProblem("bot-name", e.message, e.hint ?? `Pass --bot-name <your display name> (with --bot ${bot}) so threads are titled with your name.`, { code: e.code }));
    return null;
  }
}

/**
 * `--attach`: when the launch already fails, only checked (local paths and URL syntax, nothing downloaded); else
 * resolved, what was downloaded removed when the command ends (`downloads`).
 */
async function attachmentsOf(lists, problems, downloads) {
  if (problems.length) {
    try {
      validateAttachmentInputs(lists.attach);
    } catch (e) {
      problems.push(makeProblem("attachments", e.message, "Fix or remove the invalid --attach path/URL."));
    }
    return { attachments: [], cleanup: () => {} };
  }
  try {
    const resolved = await resolveAttachments(lists.attach);
    downloads.cleanup = resolved.cleanup;
    return { attachments: resolved.specs, cleanup: resolved.cleanup };
  } catch (e) {
    problems.push(makeProblem("attachments", e.message, "Fix or remove the invalid --attach path/URL."));
    return { attachments: [], cleanup: () => {} };
  }
}

/** An explicit model checked on its instance (not `--model auto`: the usage-floor stage picks and checks that one). */
async function validatedModel({ worker, values }, { autoModel, required, instanceId }, problems) {
  const { model, effort } = values;
  if (autoModel || !model || (required.includes("instance") && !instanceId)) return { modelSelection: null, modelWarnings: null };
  try {
    const validation = await worker.models.validate({ instanceId, model, effort });
    return { modelSelection: validation.modelSelection, modelWarnings: validation.warnings };
  } catch (e) {
    problems.push(makeProblem(modelErrorCheck(e), redactedError(e), modelErrorFix(e, { instanceId, model }), { code: e.code }));
    return { modelSelection: null, modelWarnings: null };
  }
}

/**
 * The flag checks, the title, `--attach` and an explicit model, with every problem reported at once. When required
 * options are missing, only the flag and usage problems are reported, without reading disk or manifest files (keeps
 * missing-option errors clean on unconfigured homes).
 */
async function run(ctx) {
  const { bot, values, lists, downloads } = ctx;
  const { instanceId, instanceFrom, problems, missing, required, parsed } = await checkFlags({ ...ctx, dryRun: false });
  if (missing.length) return problem(launchProblemsError(problems));
  const title = titleOf(bot, values, problems);
  const { attachments, cleanup } = await attachmentsOf(lists, problems, downloads);
  const { modelSelection, modelWarnings } = await validatedModel(ctx, { autoModel: parsed.autoModel, required, instanceId }, problems);
  if (problems.length) return problem(launchProblemsError(problems));
  const { pauseAt, pauseAtWeekly } = parsed;
  return {
    parsed,
    instanceId,
    instanceFrom,
    model: values.model,
    effort: values.effort,
    picked: null,
    title,
    attachments,
    cleanup,
    modelSelection,
    modelWarnings,
    /**
     * The thread's own thresholds, as given (kept in its record, a held launch and the output): both off with --no-pause,
     * or with --force and none given (`noPause`: "flag" | "force", lib/cli/thread-pause.js launchNoPause).
     */
    ownPause: { ...(pauseAt !== undefined ? { pauseAt } : {}), ...(pauseAtWeekly !== undefined ? { pauseAtWeekly } : {}) },
  };
}

/** `--dry-run`: every check a real launch runs, read-only, reported by lib/cli/launch/dry-run.js. */
async function dryRun(ctx) {
  const { worker, values, flags, lists, parentThreadId, deps } = ctx;
  const stage1 = await checkFlags({ ...ctx, dryRun: true });
  return finish(
    await runLaunchDryRun({
      worker,
      values,
      flags,
      lists,
      stage1,
      parentThreadId,
      releaseThreadId: deps?.releaseThreadId ?? null,
      precheckedWorktree: deps?.precheckedWorktree ?? null,
      skipWorktreeRecreate: Boolean(deps?.skipWorktreeRecreate),
      deps: {
        settings: deps.settings,
        ...(deps.resolveAutoPick ? { resolveAutoPick: deps.resolveAutoPick } : {}),
        ...(deps.resolveReviewer ? { resolveReviewer: deps.resolveReviewer } : {}),
      },
    }),
  );
}

export const stage = { name: "flags", run, dryRun };
