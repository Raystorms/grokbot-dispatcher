import { runSync } from "../../repo/sync.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `sync --repo-path <path> [--branch <name>] [--restart-watcher]
     Fetch, then fast-forward the checkout (main or a worktree) to origin/<branch>; --branch
     switches to it when clean (tracking origin's). Refuses when dirty, diverged, or a thread
     that isn't settled holds the checkout. Never resets, cleans or deletes anything.
     --restart-watcher restarts this install's watcher (old and new pid and HEAD).`;

export function validateArgs({ values }) {
  if (!values["repo-path"]) throw new Error("sync requires --repo-path <path>");
}

/** `sync --repo-path <p> [--branch <b>] [--restart-watcher]`: fast-forward a checkout to origin (lib/repo/sync.js). */
export async function run(parsed, _cmd, deps = {}) {
  validateArgs(parsed);
  const { values, flags } = parsed;
  const result = await runSync({ repoPath: values["repo-path"], branch: values.branch, restartWatcher: Boolean(flags["restart-watcher"]) }, deps);
  return { ok: true, ...result };
}
