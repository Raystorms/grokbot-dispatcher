import { DEFAULT_TEST_TIMEOUT_MS, gateText, runGate } from "../../repo/gate.js";
import { prNumber, testTimeoutMs } from "../flag-values.js";

/**
 * `gate --pr <n> [--repo-path <p>] [--test-timeout <min>]`: whether the PR is ready to merge (lib/repo/gate.js).
 * Read only. A gate that passes prints `ok: true, passed: true`; one that fails exits 1 with `code: "gate-failed"`
 * and the same fields. A short summary goes to stderr.
 */
export async function run({ values }, _cmd, deps = {}) {
  const pr = prNumber(values.pr, "gate");
  const result = await runGate({ pr, repoPath: values["repo-path"] ?? process.cwd(), testTimeoutMs: testTimeoutMs(values["test-timeout"]) ?? DEFAULT_TEST_TIMEOUT_MS }, deps);
  (deps.stderr ?? process.stderr).write(gateText(result));
  if (!result.passed) {
    const err = new Error(result.summary);
    err.code = "gate-failed";
    err.details = { gate: result };
    throw err;
  }
  return { ok: true, gate: result };
}
