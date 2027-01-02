import { fail } from "../output.js";
import { guardedThread, threadWorker } from "../helpers.js";
import { saveThreadWork } from "../../worktree/thread-work.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `interrupt --bot <id> --thread <id> [--any-thread] [--despite-takeover]
     Uncommitted work in its worktree is saved to a git ref first (savedWork), as stop does.`;

export function validateArgs({ values }) {
  if (!values.bot || !values.thread) fail("interrupt requires --bot <id> and --thread <id>");
}

/** `interrupt --bot <id> --thread <id> [--any-thread] [--despite-takeover]`. */
export async function run(parsed) {
  validateArgs(parsed);
  const { values, flags } = parsed;
  const bot = values.bot;
  const { worker, threadId } = await threadWorker(bot, values.thread);
  await guardedThread({ bot, worker, threadId, flags, command: "interrupt" });
  const { savedWork, warning } = await saveThreadWork(threadId, "interrupt");
  const result = await worker.control.interrupt(threadId);
  return { ok: true, threadId, ...result, ...(savedWork ? { savedWork } : {}), ...(warning ? { warnings: [...(result?.warnings ?? []), warning] } : {}) };
}
