import { fail } from "../output.js";
import { workerFor } from "../helpers.js";
import { prNumber } from "../flag-values.js";
import { prepareWorkerCheckout, releaseWorkerCheckout } from "../../worktree/worker.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `worktree --bot <id> --repo-path <path> [--branch <name>] [--base <ref> | --pr <n>] [--skip-lfs] [--explain]
     --explain shows which worktrees can be reused and why. Your idle T3 thread's
     clean worktree can be reused once HEAD is on a remote branch (reusedIdle).
     The thread stays unsettled and send restores its branch in a separate checkout.
     A branch is used as it is (one only on origin is tracked), and only ever fast-forwarded,
     in a clean tree, to --base (else origin/<branch>, else the project's upstream default
     branch, else origin/<default>). The branch's own worktree whose folder is gone is made
     again there. With no origin remote nothing is fetched and the local default branch is used.
worktree --worker [--repo-path <path>] [--branch <name>] [--base <ref>] [--skip-lfs] [--bot <id>] [--ticket <id>]
worktree --worker --release <path>
     A checkout for a subagent or delegated task, from the same pool: a clean, free one, the
     warmest first, else a new one. Nothing is reverted and no branch deleted. Starts at the
     HEAD of --repo-path (default: this folder). Free again when the worker's turn ends, its
     thread is settled, or with --release.`;

/** `worktree --worker`'s own options, as prepareWorkerCheckout takes them. */
function workerArgs({ values, flags }, env = process.env) {
  if (values.pr !== undefined || flags.explain) fail("worktree --worker takes no --pr or --explain");
  return {
    repoPath: values["repo-path"] ?? process.cwd(),
    branch: values.branch,
    base: values.base,
    bot: values.bot,
    ticket: values.ticket ?? null,
    sessionId: env.CLAUDE_CODE_SESSION_ID ?? env.CODEX_THREAD_ID ?? null,
    skipLfs: Boolean(flags["skip-lfs"]),
  };
}

export function validateArgs(parsed) {
  const { values, flags } = parsed;
  if (flags.worker) return values.release !== undefined ? { release: values.release } : workerArgs(parsed);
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
  const args = validateArgs(parsed);
  if (flags.worker) return args.release !== undefined ? releaseWorkerCheckout(args.release) : prepareWorkerCheckout(args);
  const { bot, repoPath, pr } = args;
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
