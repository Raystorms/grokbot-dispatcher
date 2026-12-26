import { MODEL_TOGGLES, modelToggles } from "../../../model-toggles.js";
import { toggleBackendError } from "../../../backend/errors.js";
import { resolveAttachments, validateAttachmentInputs } from "../../../attachment-download.js";
import { redactedError } from "../../../redact.js";
import { botDisplayName, validateBotName } from "../../../state/bots.js";
import { botTitle, titleNameFor } from "../../../thread-title.js";
import { checkLaunchFlags, launchProblemsError, makeProblem } from "../check.js";
import { problem } from "../result.js";
import { autoPickGateOf, pickedChoice } from "../auto-pick.js";

/** The flag checks (lib/cli/launch/check.js) for this launch. */
async function checkFlags({ worker, values, flags, lists, dryRun, deps }) {
  const checked = await checkLaunchFlags({ worker, values, flags, lists, dryRun, settings: deps.settings });
  const error = toggleBackendError(worker.backend, flags);
  if (error) {
    checked.problems.push(makeProblem(error.check, error.message, error.fix, { code: error.code }));
  }
  return checked;
}

/**
 * The thread's title, "<display name> · <title>"; a bot without a display name is a problem. A dry run keeps nothing,
 * so a `--bot-name` given (kept before a real launch runs) is checked and used here, and no title is no title.
 */
function titleOf(bot, values, problems, dryRun = false) {
  try {
    if (!dryRun) return botTitle(titleNameFor(bot, botDisplayName(bot)), values.title);
    if (values["bot-name"] !== undefined) validateBotName(values["bot-name"]);
    const name = titleNameFor(bot, values["bot-name"] ?? botDisplayName(bot));
    return values.title?.trim() ? botTitle(name, values.title) : null;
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

function modelErrorCheck(e) {
  if (e?.check) return e.check;
  const m = String(e?.message ?? "");
  if (/effort/i.test(m)) return "effort";
  if (/instance|provider cache|manifest/i.test(m)) return "instance";
  return "model";
}

function modelErrorFix(e, { instanceId, model }) {
  if (e?.fix) return e.fix;
  const m = String(e?.message ?? "");
  if (/does not support --effort/i.test(m)) return `Drop --effort (model "${model}" does not support it), or pick a model that does.`;
  const allowed = /allowed:\s*([^)]+)$|it has:\s*([^)]+)\)/i.exec(m);
  if (allowed) return `Pass one of --effort ${(allowed[1] ?? allowed[2]).trim()} (or drop --effort).`;
  if (/instance/i.test(m)) return "Pass a valid --instance <id> (or omit it if a project default is set).";
  return `Pick a supported --model for ${instanceId ? `instance "${instanceId}"` : "this backend"}.`;
}

/**
 * A model checked on its instance: an explicit one (not `--model auto`: the usage-floor stage picks and checks that one
 * in a real launch), or in a dry run the one it picked. None to check, or no instance where one is required: unchecked.
 */
async function validatedModel({ worker, flags }, { model, effort, required, instanceId }, problems) {
  if (!model || (required.includes("instance") && !instanceId)) return { modelSelection: null, modelWarnings: null };
  if (problems.some((p) => MODEL_TOGGLES.includes(p.check))) return { modelSelection: null, modelWarnings: null }; // checkFlags already refused it
  try {
    const validation = await worker.models.validate({ instanceId, model, effort, ...modelToggles(flags) });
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
  const model = parsed.autoModel ? null : values.model;
  const { modelSelection, modelWarnings } = await validatedModel(ctx, { model, effort: values.effort, required, instanceId }, problems);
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

/**
 * `--model auto` in a dry run: the usage-paced pick a real launch makes (it only reads usage), its gate's hold
 * (`wouldHold`), or the problem a pick that fails is. A real launch picks in the usage-floor stage, after the key; a dry
 * run previews it here, before the title and the key, so its problem is reported first and a key whose pick fails
 * reports that instead of a replay.
 */
async function dryRunPick(ctx, { parsed, instanceId, instanceFrom }, problems) {
  const none = { picked: null, wouldHold: null, instanceId, instanceFrom, model: ctx.values.model, effort: ctx.values.effort };
  if (!parsed.autoModel || parsed.autoDifficulty === null) return none;
  try {
    const gate = await autoPickGateOf({ ...ctx, parsed });
    if (gate.hold) {
      const { reason, blockedBy, expectedStartAt } = gate.hold;
      return { ...none, wouldHold: { reason, blockedBy, expectedStartAt } };
    }
    return { ...none, picked: gate.picked, ...pickedChoice({ instanceId, instanceFrom, effort: none.effort }, gate.picked) };
  } catch (e) {
    const fix = e?.hint ?? 'Run "grokbot-dispatcher pick --difficulty <1-5>" to see the candidates, or pass an explicit --instance and --model.';
    problems.push(makeProblem("model", redactedError(e), fix, { code: e?.code }));
    return none;
  }
}

/** `--attach` in a dry run: only checked (local paths and URL syntax), nothing downloaded. */
function dryRunAttachments(lists, problems) {
  if (!lists?.attach?.length) return { attachments: [], attachmentsValid: true };
  try {
    return { attachments: validateAttachmentInputs(lists.attach).specs, attachmentsValid: true };
  } catch (e) {
    problems.push(makeProblem("attachments", e.message, "Fix or remove the invalid --attach path/URL (local file or public https:// link within size limits)."));
    return { attachments: [], attachmentsValid: false };
  }
}

/**
 * `--dry-run`: the flag checks, `--model auto`'s pick (dryRunPick), the title, `--attach` and the model, read-only, every
 * problem and warning added to what the dry run found (`found`, lib/cli/launch/dry-run.js) rather than stopping it.
 */
async function dryRun(ctx) {
  const { bot, values, lists, found } = ctx;
  const checked = await checkFlags({ ...ctx, dryRun: true });
  const { problems } = found;
  problems.push(...checked.problems);
  const { parsed, required } = checked;
  const pick = await dryRunPick(ctx, checked, problems);
  const title = bot ? titleOf(bot, values, problems, true) : null;
  const { attachments, attachmentsValid } = dryRunAttachments(lists, problems);
  // `--model auto` with nothing picked: no model to check (a held launch's is picked when it starts).
  const model = parsed.autoModel && !pick.picked ? null : pick.model;
  const { modelSelection, modelWarnings } = await validatedModel(ctx, { model, effort: pick.effort, required, instanceId: pick.instanceId }, problems);
  if (modelWarnings?.length) found.warnings.push(...modelWarnings);
  return { parsed, required, ...pick, title, attachments, attachmentsValid, modelSelection };
}

export const stage = { name: "flags", run, dryRun };
