import { DEFAULT_TEST_TIMEOUT_MS, gateText, runGate } from "../../repo/gate.js";
import { prNumber, testTimeoutMs } from "../flag-values.js";
import { codedError } from "../../coded-error.js";
import { waitText } from "../wait-text.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `gate --pr <n> [--repo-path <path>] [--test-timeout <min>]
     Read only: is the PR ready to merge? In the checkout of its head branch: fetched,
     HEAD is the PR's head, has origin/<base>, clean tree, privacy scan, the full test
     run (default 30 min; what the base branch's verification policy asks for instead,
     when it has one: see verify), no leftover test processes, GitHub says mergeable.
     Pass/fail per check, test counts and the head sha; exit 1 (gate-failed) when one fails.`;

/**
 * `gate --pr <n> [--repo-path <p>] [--test-timeout <min>]`: whether the PR is ready to merge (lib/repo/gate.js).
 * Read only. A gate that passes prints `ok: true, passed: true`; one that fails exits 1 with `code: "gate-failed"`
 * and the same fields. A short summary goes to stderr.
 */
export async function run({ values }, _cmd, deps = {}) {
  const say = (text) => (deps.stderr ?? process.stderr).write(text);
  const pr = prNumber(values.pr, "gate");
  const result = await runGate({ pr, repoPath: values["repo-path"] ?? process.cwd(), testTimeoutMs: testTimeoutMs(values["test-timeout"]) ?? DEFAULT_TEST_TIMEOUT_MS }, { onWait: (what, w) => say(waitText(w, what)), ...deps });
  say(gateText(result));
  if (!result.passed) {
    throw codedError(result.summary, "gate-failed", { details: { gate: result } });
  }
  return { ok: true, gate: result };
}
