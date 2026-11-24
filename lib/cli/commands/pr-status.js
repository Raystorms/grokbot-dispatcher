import { prStatus, repoSlug } from "../../repo/checks.js";
import { prNumber } from "../flag-values.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `pr-status --pr <n> [--repo <owner/name> | --repo-path <path>] [--bot <id>]
     Read only, one answer for a wake: state, mergeable, base, head ref and sha, every check
     (required or not), a redacted log excerpt for each failed one and how it did on the
     base's last 5 commits (flaky hint); with --bot, the thread that owns the branch (full id)
     and whether its branch tip is the PR's head.`;

/**
 * `pr-status --pr <n> [--repo <owner/name> | --repo-path <path>] [--bot <id>]`: the PR's state, mergeability, head,
 * every check (required or not) with a log excerpt and the base branch's record for each failed one, and with --bot
 * the thread that owns the branch (lib/repo/checks.js). Read only.
 */
export function validateArgs({ values }) {
  const pr = prNumber(values.pr, "pr-status");
  const repo = repoSlug(values.repo);
  if (repo && values["repo-path"]) throw new Error("use only one of --repo or --repo-path");
  return { pr, repo };
}

export async function run(parsed, _cmd, deps = {}) {
  const { values } = parsed;
  const { pr, repo } = validateArgs(parsed);
  return { ok: true, ...(await prStatus({ pr, repo, repoPath: values["repo-path"], bot: values.bot }, deps)) };
}
