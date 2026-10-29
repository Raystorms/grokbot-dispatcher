import { fail } from "../output.js";
import { workerFor } from "../helpers.js";

/** `worktree --bot <id> --repo-path <path> [--branch <name>] [--base <ref>] [--explain] [--skip-lfs]`. */
export async function run({ values, flags }) {
  const bot = values.bot;
  const repoPath = values["repo-path"];
  if (!bot || !repoPath) fail("worktree requires --bot <id> and --repo-path <path>");
  const worker = workerFor(bot);
  await worker.connect();
  return worker.worktrees.prepare({
    botId: bot,
    repoPath,
    branch: values.branch,
    base: values.base,
    explainOnly: Boolean(flags.explain),
    skipLfs: Boolean(flags["skip-lfs"]),
  });
}
