import { gateText } from "../../repo/gate.js";
import { runMerge } from "../../repo/merge.js";
import { prNumber, testTimeoutMs } from "../flag-values.js";

/**
 * `merge --bot <id> --pr <n> [--method merge|squash|rebase] [--repo-path <p>] [--sync <path>]... [--restart-watcher]
 * [--test-timeout <min>]`: gate, merge, settle the PR's thread, sync (lib/repo/merge.js; the method left out is
 * settings.json's `mergeMethod`, else a merge commit). The gate's lines and what was done go to stderr.
 */
export function validateArgs({ values }) {
  if (!values.bot) throw new Error("merge requires --bot <id> and --pr <n>");
  const pr = prNumber(values.pr, "merge");
  const timeout = testTimeoutMs(values["test-timeout"]);
  return { pr, testTimeoutMs: timeout };
}

export async function run(parsed, _cmd, deps = {}) {
  const { values, flags, lists } = parsed;
  const { pr, testTimeoutMs: timeout } = validateArgs(parsed);
  const err = deps.stderr ?? process.stderr;
  try {
    const result = await runMerge(
      {
        bot: values.bot,
        pr,
        method: values.method,
        repoPath: values["repo-path"],
        syncPaths: lists.sync ?? [],
        restartWatcher: Boolean(flags["restart-watcher"]),
        testTimeoutMs: timeout,
      },
      deps,
    );
    err.write(`${gateText(result.gate)}${result.summary}\n`);
    return { ok: true, ...result };
  } catch (e) {
    if (e?.details?.gate) err.write(gateText(e.details.gate));
    throw e;
  }
}
