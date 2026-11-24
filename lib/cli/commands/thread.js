import { fail } from "../output.js";
import { threadWorker } from "../helpers.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `thread <id>                       (full snapshot, ~170 KB; prefer read)`;

export function validateArgs({ positional }) {
  if (!positional[1]) fail("thread requires <id>");
}

/** `thread <id>`: the full snapshot. */
export async function run(parsed) {
  validateArgs(parsed);
  const { positional, values } = parsed;
  const { worker, threadId } = await threadWorker(values.bot, positional[1]);
  await worker.connect();
  const detail = await worker.threads.snapshot(threadId);
  return { ok: true, threadId, snapshot: detail };
}
