import { repoSlug } from "../../repo/checks.js";
import { cancelMerge, MAX_TIMEOUT_MIN, queueMerge } from "../../repo/merge-queue.js";
import { mergeTimeoutMin, prNumber } from "../flag-values.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `merge-when-green --bot <id> --pr <n> [--repo <owner/name> | --repo-path <path>]
      [--method merge|squash|rebase] [--body <text>] [--thread <id>] [--sync <path>]...
      [--restart-watcher] [--rerun-failed-once] [--no-rerun-cancelled] [--no-update-branch]
      [--timeout <min>] [--repin]
     Only after the user approved the merge. Pins the PR's head and returns at once; the
     watcher waits for the required GitHub checks (default 180 min), merges that exact head,
     settles the thread, syncs, and sends one merge-result wake (or says why it didn't merge:
     a failed check with its log, head moved, conflict, timeout). Same method rules as merge.
     Retries once by itself instead of waking: checks only cancelled are re-run (off with
     --no-rerun-cancelled); a merge that lost a race to its base gets the base merged in by
     GitHub and merges once that head's checks pass (off with --no-update-branch).
     Again for the same head: updates the queued merge. The head moved since it was pinned:
     refused (head-moved, nothing changed); --repin pins the new head, only once the user
     approved the new commits.
merge-when-green --cancel --bot <id> --pr <n> [--repo <owner/name>]`;

/**
 * `merge-when-green --bot <id> --pr <n> [--repo <owner/name> | --repo-path <path>] [--method merge|squash|rebase]
 * [--body <text>] [--thread <id>] [--sync <path>]... [--restart-watcher] [--rerun-failed-once] [--no-rerun-cancelled]
 * [--no-update-branch] [--timeout <min>] [--repin]`:
 * pin the PR's head and queue the merge for the watcher, which merges once the required checks pass and wakes the bot
 * once (lib/repo/merge-queue.js). Returns at once. Again for a PR whose head moved since it was pinned: refused
 * (`head-moved`) unless `--repin`. `--cancel --pr <n>` drops a queued merge that hasn't started.
 */
export function validateArgs({ values, flags }) {
  if (!values.bot) throw new Error("merge-when-green requires --bot <id> and --pr <n>");
  const pr = prNumber(values.pr, "merge-when-green");
  const repo = repoSlug(values.repo);
  if (repo && values["repo-path"]) throw new Error("use only one of --repo or --repo-path");
  const timeoutMin = flags.cancel ? null : mergeTimeoutMin(values.timeout, MAX_TIMEOUT_MIN);
  return { pr, repo, timeoutMin };
}

export async function run(parsed, _cmd, deps = {}) {
  const { values, flags, lists } = parsed;
  const { pr, repo, timeoutMin } = validateArgs(parsed);
  if (flags.cancel) {
    const out = cancelMerge({ bot: values.bot, pr, repo }, deps);
    return { ok: true, ...out, ...(flags.repin ? { warnings: ["--repin does nothing with --cancel"] } : {}) };
  }
  const result = await queueMerge(
    {
      bot: values.bot,
      pr,
      repo,
      repoPath: values["repo-path"],
      method: values.method,
      body: values.body,
      thread: values.thread,
      syncPaths: lists.sync ?? [],
      restartWatcher: Boolean(flags["restart-watcher"]),
      rerunFailedOnce: Boolean(flags["rerun-failed-once"]),
      rerunCancelled: !flags["no-rerun-cancelled"],
      updateBranch: !flags["no-update-branch"],
      repin: Boolean(flags.repin),
      timeoutMin,
    },
    deps,
  );
  return { ok: true, ...result };
}
