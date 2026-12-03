import { fail } from "../output.js";
import { assertBotMayUseThread } from "../../state/thread-access.js";
import { botAndThread, botAndThreadIds } from "../helpers.js";
import { fastBackendError } from "../../backend/errors.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `model --bot <id> --thread <id> --model <id> [--instance <id>]
      [--effort <id>] [--fast] [--any-thread]        (between turns only)
      --fast selects the Fast service tier for a supported Codex model on T3.`;

export function validateArgs(parsed, cmd) {
  botAndThreadIds(cmd, parsed);
  if (!parsed.values.model) fail("model requires --model <id> (and --instance <id> to change provider)");
}

export async function run(parsed, cmd) {
  const { values, flags } = parsed;
  const { bot, worker, threadId } = await botAndThread(cmd, parsed);
  assertBotMayUseThread(bot, threadId, parsed.flags);
  if (!values.model) fail("model requires --model <id> (and --instance <id> to change provider)");
  if (flags.fast && worker.backend !== "t3") throw fastBackendError(worker.backend);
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
    ...(flags.fast ? { fast: true } : {}),
  });
  const result = await worker.models.set({ threadId, modelSelection });
  return { ok: true, threadId, ...result, ...(warnings?.length ? { warnings } : {}) };
}
