import { gateText } from "../../repo/gate.js";
import { runMerge } from "../../repo/merge.js";
import { prNumber, testTimeoutMs } from "../flag-values.js";

/**
 * `merge --bot <id> --pr <n> [--squash | --merge] [--repo-path <p>] [--sync <path>]... [--restart-watcher]
 * [--test-timeout <min>]`: gate, merge, settle the PR's thread, sync (lib/repo/merge.js). The gate's lines and what
 * was done go to stderr.
 */
export async function run({ values, flags, lists }, _cmd, deps = {}) {
  if (!values.bot) throw new Error("merge requires --bot <id> and --pr <n>");
  const pr = prNumber(values.pr, "merge");
  if (flags.squash && flags.merge) throw new Error("Pass --squash or --merge, not both");
  const err = deps.stderr ?? process.stderr;
  try {
    const result = await runMerge(
      {
        bot: values.bot,
        pr,
        method: flags.merge ? "merge" : "squash",
        repoPath: values["repo-path"],
        syncPaths: lists.sync ?? [],
        restartWatcher: Boolean(flags["restart-watcher"]),
        testTimeoutMs: testTimeoutMs(values["test-timeout"]),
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
