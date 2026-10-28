import { fail } from "../../output.js";
import { assertBotMayUseThread } from "../../backend/t3/thread-access.js";
import { botAndThread } from "../helpers.js";

/** `model --bot <name> --thread <id> --model <id> [--instance <id>] [--effort <id>] [--any-thread]`. */
export async function run(parsed, cmd) {
  const { values } = parsed;
  const { bot, worker, threadId } = await botAndThread(cmd, parsed);
  assertBotMayUseThread(bot, threadId, parsed.flags);
  if (!values.model) fail("model requires --model <id> (and --instance <id> to change provider)");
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
  });
  const result = await worker.models.set({ threadId, modelSelection });
  return { ok: true, threadId, ...result, ...(warnings?.length ? { warnings } : {}) };
}
