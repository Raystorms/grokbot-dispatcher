/**
 * A checkout's old build and log output, removed by its policy's `outputs` (the rules and what they pick:
 * lib/compute/outputs.js; here is what git says about each path, and when it happens).
 */
import { checkoutOf } from "../compute/job.js";
import { cleanOutputs } from "../compute/outputs.js";
import { jobsRunningIn } from "../compute/queue.js";
import { inGroups } from "../text.js";
import { git } from "./git.js";
import { runProcess } from "./run.js";
import { readPolicy } from "./verify-policy.js";

/** Characters of paths one git call gets (Windows takes 32,767 in all). */
const PATHS_PER_CALL_CHARS = 8_000;

/** Which of `relPaths` in the checkout git ignores and tracks nothing in: what may be removed. */
async function disposableIn(root, relPaths, deps) {
  const disposable = new Set();
  for (const group of inGroups(relPaths, PATHS_PER_CALL_CHARS)) {
    const ignored = await (deps.run ?? runProcess)("git", ["-c", "core.quotePath=false", "check-ignore", "--", ...group], { cwd: root });
    const names = new Set(ignored.code === 0 ? ignored.stdout.split(/\r?\n/) : []);
    const tracked = (await git(["--literal-pathspecs", "ls-files", "-z", "--", ...group], root, deps)).split("\0");
    for (const p of group) if (names.has(p) && !tracked.some((t) => t === p || t.startsWith(`${p}/`))) disposable.add(p);
  }
  return disposable;
}

/** Remove what the rules pick in the checkout at `root`; nothing while a queued job runs there. */
export async function cleanCheckout(root, rules, { dryRun = false } = {}, deps = {}) {
  const busy = jobsRunningIn(root, deps);
  if (busy.length && !dryRun) return { removed: [], kept: [], skipped: `a job is running there: ${busy[0].label}` };
  return cleanOutputs({ root, rules, dryRun }, { disposable: (paths) => disposableIn(root, paths, deps) });
}

/**
 * After a job in `dir` that may have made new output: in a linked worktree the old one goes. Never a reason for the job
 * to count as failed: `{ cleaned? }`, or `{ warnings }` when it couldn't be done.
 */
export async function cleanAfterJob(dir, deps = {}) {
  const checkout = checkoutOf(dir);
  if (!checkout?.linked) return {};
  try {
    const rules = readPolicy(checkout.root)?.outputs ?? [];
    const { removed } = rules.length ? await cleanCheckout(checkout.root, rules, {}, deps) : { removed: [] };
    return removed.length ? { cleaned: removed } : {};
  } catch (e) {
    return { warnings: [`Old output was not removed: ${e.message}`] };
  }
}
