import { fail } from "../output.js";
import { workerFor } from "../helpers.js";
import { prNumber } from "../flag-values.js";

export function validateArgs({ values }) {
  const bot = values.bot;
  const repoPath = values["repo-path"];
  if (!bot || !repoPath) fail("worktree requires --bot <id> and --repo-path <path>");
  const pr = values.pr !== undefined ? prNumber(values.pr, "worktree --pr") : null;
  if (pr !== null && values.base !== undefined) fail("use only one of --base or --pr");
  return { bot, repoPath, pr };
}

/** `worktree --bot <id> --repo-path <path> [--branch <name>] [--base <ref> | --pr <n>] [--explain] [--skip-lfs]`. */
export async function run(parsed) {
  const { values, flags } = parsed;
  const { bot, repoPath, pr } = validateArgs(parsed);
  const worker = workerFor(bot);
  await worker.connect();
  return worker.worktrees.prepare({
    botId: bot,
    repoPath,
    branch: values.branch,
    base: values.base,
    ...(pr !== null ? { pr } : {}),
    explainOnly: Boolean(flags.explain),
    skipLfs: Boolean(flags["skip-lfs"]),
  });
}
