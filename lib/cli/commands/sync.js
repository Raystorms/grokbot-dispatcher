import { runSync } from "../../repo/sync.js";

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
