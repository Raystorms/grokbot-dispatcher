import { fail } from "../output.js";
import { workerFor } from "../helpers.js";
import { prNumber } from "../flag-values.js";
import { expandHome } from "../../paths.js";
import { pathsEqual } from "../../fs-paths.js";
import { checkLanding } from "../../repo/landing-check.js";
import { activeLanes, findOverlaps, landedConflicts } from "../../repo/overlap.js";
import { listSavedWork, savedWorkOut, saveWork } from "../../worktree/saved-work.js";
import { mainCheckout } from "../../worktree/upstream.js";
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
     thread is settled, or with --release. savedWork: what gone workers left unfinished.
worktree --save [--repo-path <checkout>]
     Save a checkout's uncommitted work (new files too) to a git ref before you cancel or
     replace whoever works there; the files, index and branch stay as they are and nothing is
     committed. stop, interrupt, a pause, a usage limit and reuse of a worktree save it by
     themselves, and a launch on the same branch (or next) tells the new thread of it.
worktree --saved [--repo-path <path>] [--branch <name>] [--thread <id>]
     The saved work of a repository, newest first. take: the command that merges it into a
     checkout's files, run there.
worktree --overlaps [--repo-path <path>]
     Active threads and workers that edit the same lines, committed or not, Git LFS files
     included; without --repo-path, in every repository. The watcher also wakes their bot once for each (overlap).
worktree --landing [--repo-path <checkout>] [--base <branch>]
     Whether a checkout's work conflicts with what has landed on its target branch (default:
     origin's default branch), merged in memory: no checkout is touched. Edits that can both be
     kept don't count. The watcher checks each thread that finishes, and has it resolve a
     conflict once (result.landing in the wake); a worker is checked as it ends.`;

/** `worktree`'s looks at a repository, by flag: none of them makes or changes a checkout. */
const LOOKS = {
  save: async (at) => {
    const saved = await saveWork(at, { reason: "asked" });
    return { savedWork: saved && savedWorkOut(saved), ...(saved ? {} : { note: "nothing uncommitted to save" }) };
  },
  saved: async (at, { branch, thread }) => ({ savedWork: (await listSavedWork(at, { branch, threadId: thread })).map(savedWorkOut) }),
  overlaps: async (at, _values, asked) => {
    const { overlaps, problems } = await findOverlaps(activeLanes(), asked ? { repoPath: at } : {});
    const main = asked ? (mainCheckout(at) ?? at) : null;
    const landed = landedConflicts().filter((o) => !main || pathsEqual(o.repo, main));
    return { overlaps: [...overlaps, ...landed], ...(problems.length ? { warnings: problems } : {}) };
  },
  landing: async (at, { base }) => {
    const landing = await checkLanding(at, { into: base, fetch: true });
    return { landing, ...(landing ? {} : { note: "nothing of its own to land" }) };
  },
};
const lookIn = (flags) => Object.keys(LOOKS).filter((name) => flags[name]);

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
  const looks = lookIn(flags);
  if (looks.length > 1 || (looks.length && flags.worker)) fail("use only one of --worker, --save, --saved, --overlaps or --landing");
  if (looks.length) return { look: looks[0], at: expandHome(values["repo-path"] ?? process.cwd()) };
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
  if (args.look) return { ok: true, ...(await LOOKS[args.look](args.at, values, values["repo-path"] !== undefined)) };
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
