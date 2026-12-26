import { modelToggles } from "../../model-toggles.js";
import { fail } from "../output.js";
import { assertBotMayUseThread } from "../../state/thread-access.js";
import { botAndThread, botAndThreadIds, checkThreadModelFlags } from "../helpers.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `model --bot <id> --thread <id> --model <id> [--instance <id>]
      [--effort <id>] [--fast | --no-fast] [--ultracode | --no-ultracode] [--any-thread] [--dry-run]        (between turns only)
      On T3, --dry-run previews the new model selection without switching.`;

export function validateArgs(parsed, cmd) {
  botAndThreadIds(cmd, parsed);
  if (!parsed.values.model) fail("model requires --model <id> (and --instance <id> to change provider)");
}

export async function run(parsed, cmd) {
  const { values, flags } = parsed;
  const dryRun = Boolean(flags["dry-run"]);
  const { bot, worker, threadId } = await botAndThread(cmd, parsed, { dryRun });
  assertBotMayUseThread(bot, threadId, parsed.flags);
  if (!values.model) fail("model requires --model <id> (and --instance <id> to change provider)");
  checkThreadModelFlags(worker.backend, flags, "model");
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
    ...modelToggles(flags),
  });
  const result = await worker.models.set({ threadId, modelSelection, ...(dryRun ? { dryRun } : {}) });
  return { ok: true, threadId, ...modelToggles(flags), ...result, ...(warnings?.length ? { warnings } : {}) };
}
