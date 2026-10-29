import { runSync } from "../../repo/sync.js";

/** `sync --repo-path <p> [--branch <b>] [--restart-watcher]`: fast-forward a checkout to origin (lib/repo/sync.js). */
export async function run({ values, flags }, _cmd, deps = {}) {
  if (!values["repo-path"]) throw new Error("sync requires --repo-path <path>");
  const result = await runSync({ repoPath: values["repo-path"], branch: values.branch, restartWatcher: Boolean(flags["restart-watcher"]) }, deps);
  return { ok: true, ...result };
}
