import { cleanEnv, run } from "./proc.mjs";
import { checkOf } from "./suite.mjs";
import { changedFiles } from "./workspace.mjs";

/** Names of the failed tests in TAP output. */
export const failedTests = (tap) => [...tap.matchAll(/^not ok \d+ - (.+?)(?: #.*)?$/gm)].map((match) => match[1]);

/** The task's hidden check run against the checkout in `dir`: the names of what failed (empty: it passed). */
export async function runCheck(task, dir) {
  const result = await run(process.execPath, ["--test", "--test-reporter=tap", checkOf(task)], { env: { ...cleanEnv(), BENCH_REPO: dir }, timeoutMs: 60_000 });
  if (result.code === 0) return [];
  const names = failedTests(result.stdout).filter((name) => !name.endsWith("check.mjs"));
  return names.length ? names : ["the check could not run"];
}

/** A finished run's outcome: the hidden check, the repo's own tests, and whether the agent touched the tests. */
export async function judge(task, dir) {
  const failed = await runCheck(task, dir);
  const own = await run(process.execPath, ["--test"], { cwd: dir, timeoutMs: 60_000 });
  const files = await changedFiles(dir);
  return { passed: failed.length === 0 && own.code === 0, failedChecks: failed, ownTests: own.code === 0, wroteTests: files.some((file) => file.startsWith("test/")) };
}
