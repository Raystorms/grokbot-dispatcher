// A fake `gh` for pr-status and merge-when-green: one pull request on GitHub with CI checks, failed-job logs, the base
// branch's check history, re-runs and merges. Nothing reaches GitHub; every call is recorded in `calls`.
import { runProcess } from "../lib/repo/run.js";

export const REPO = "example/app";
export const HEAD = "a".repeat(40);
export const NEW_HEAD = "b".repeat(40);
export const MERGE_COMMIT = "c".repeat(40);

/** A check as `gh pr checks --json` gives it. */
export const check = (name, bucket, o = {}) => ({
  name,
  state: { pass: "SUCCESS", fail: "FAILURE", pending: "IN_PROGRESS", skipping: "SKIPPED", cancel: "CANCELLED" }[bucket],
  bucket,
  workflow: "CI",
  link: `https://github.com/${REPO}/actions/runs/${o.run ?? 100}/job/${o.job ?? 200}`,
  ...o.extra,
});

/** The PR's fields as `gh pr view --json` gives them. */
export const pr = (o = {}) => ({
  number: 7,
  url: `https://github.com/${REPO}/pull/7`,
  state: "OPEN",
  isDraft: false,
  headRefName: "feature",
  headRefOid: HEAD,
  baseRefName: "main",
  mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN",
  mergeCommit: null,
  mergedAt: null,
  ...o,
});

/**
 * `state` is changed by the test between passes: `pr` (fields), `checks`, `required` (names, or [] for none),
 * `logs` (job id -> log text), `base` ({ sha: [{ name, conclusion }] }, newest first), `mergeError`, `rerunError`,
 * `allowed`. A merge makes the PR MERGED at its head.
 */
export function fakeCi(initial = {}) {
  const state = { pr: pr(), checks: [], required: [], logs: {}, base: {}, allowed: ["merge", "squash", "rebase"], ...initial };
  const calls = [];
  const ok = (stdout) => ({ code: 0, stdout: typeof stdout === "string" ? stdout : JSON.stringify(stdout), stderr: "", timedOut: false, ms: 1 });
  const no = (stderr, code = 1) => ({ code, stdout: "", stderr, timedOut: false, ms: 1 });
  const run = async (cmd, args, opts) => {
    if (cmd !== "gh") return runProcess(cmd, args, opts);
    calls.push(args);
    const [a, b] = args;
    if (a === "pr" && b === "view") return ok(state.pr);
    if (a === "pr" && b === "checks") {
      if (args.includes("--required")) {
        const req = state.checks.filter((c) => state.required.includes(c.name));
        return req.length ? ok(req.map((c) => ({ name: c.name }))) : no("no required checks reported on the 'feature' branch");
      }
      return state.checks.length ? ok(state.checks) : no("no checks reported on the 'feature' branch");
    }
    if (a === "run" && b === "view") {
      const job = args[args.indexOf("--job") + 1];
      return state.logs[job] !== undefined ? ok(state.logs[job]) : no("log not found");
    }
    if (a === "run" && b === "rerun") return state.rerunError ? no(state.rerunError) : ok("");
    if (a === "api") {
      const url = args[1];
      if (/\/commits\?sha=/.test(url)) return ok(Object.keys(state.base).map((sha) => ({ sha })));
      const m = /\/commits\/([0-9a-f]+)\/check-runs/.exec(url);
      if (m) {
        const runs = (state.base[m[1]] ?? []).map((r) => ({ status: "completed", output: { text: "x".repeat(1000) }, ...r }));
        // `--jq` keeps only what it projects, as gh does.
        return ok(args.includes("--jq") ? runs.map(({ name, status, conclusion }) => ({ name, status, conclusion })) : { check_runs: runs });
      }
      return no(`unexpected api ${url}`);
    }
    if (a === "pr" && b === "merge") {
      if (state.mergeError) return no(state.mergeError);
      const at = args[args.indexOf("--match-head-commit") + 1];
      if (at !== state.pr.headRefOid) return no("Head branch was modified");
      state.pr = { ...state.pr, state: "MERGED", mergeCommit: { oid: MERGE_COMMIT }, mergedAt: "2026-11-03T10:00:00Z" };
      return ok("");
    }
    if (a === "repo" && b === "view") {
      const al = state.allowed;
      return ok({ mergeCommitAllowed: al.includes("merge"), squashMergeAllowed: al.includes("squash"), rebaseMergeAllowed: al.includes("rebase") });
    }
    return no(`unexpected gh ${args.join(" ")}`);
  };
  return { run, calls, state, count: (a, b) => calls.filter((c) => c[0] === a && c[1] === b).length };
}
