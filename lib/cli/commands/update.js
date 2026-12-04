import { callingT3ThreadId } from "../../env.js";
import { sendThreadUpdate } from "../../watcher/thread-update.js";

export const help = `update --file <absolute path> [--bot <id>] [--thread <id>] [--dry-run]
     Send the registered T3 lead's progress file and image paths to its bot (defaults to this thread).
     Dry run prints the wake payload without sending it or recording the update.`;

export function run({ values, flags }, _cmd, deps = {}) {
  return sendThreadUpdate({
    file: values.file,
    bot: values.bot,
    thread: values.thread?.trim() ?? callingT3ThreadId(deps.env),
    dryRun: Boolean(flags["dry-run"]),
  }, deps);
}
