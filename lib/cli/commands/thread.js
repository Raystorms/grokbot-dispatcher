import { fail } from "../../output.js";
import { workerFor } from "../helpers.js";

/** `thread <id>`: the full snapshot. */
export async function run({ positional, values }) {
  if (!positional[1]) fail("thread requires <id>");
  const worker = workerFor(values.bot);
  const threadId = await worker.threads.resolveId(positional[1]);
  await worker.connect();
  const detail = await worker.threads.snapshot(threadId);
  return { ok: true, threadId, snapshot: detail };
}
