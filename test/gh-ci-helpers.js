// A fake `gh` for pr-status and merge-when-green: one pull request on GitHub with CI checks, failed-job logs, the base
// branch's check history, re-runs and merges. Nothing reaches GitHub; every call is recorded in `calls`.
import { runProcess } from "../lib/repo/run.js";

export const REPO = "example/app";
export const HEAD = "a".repeat(40);
export const NEW_HEAD = "b".repeat(40);
export const MERGE_COMMIT = "c".repeat(40);
/** The head GitHub's update-branch makes: a merge of the PR's head and the base's tip (BASE_TIP). */
export const UPDATED_HEAD = "d".repeat(40);
export const BASE_TIP = "e".repeat(40);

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
 * `allowed`, `updateBranchError`, `parents` (sha -> parent shas), `committers` (sha -> login, default `web-flow`),
 * `baseAncestors` (shas the base's tip is ahead of). A merge makes the PR MERGED at its head. An update-branch
 * moves the head to UPDATED_HEAD, a merge commit of the old head and BASE_TIP (`updateBranchLag`: the head moves only
 * on the next PR read after that many reads).
 */
export function fakeCi(initial = {}) {
  const state = { pr: pr(), checks: [], required: [], logs: {}, base: {}, allowed: ["merge", "squash", "rebase"], parents: {}, ...initial };
  let pendingUpdate = null;
  const calls = [];
  const ok = (stdout) => ({ code: 0, stdout: typeof stdout === "string" ? stdout : JSON.stringify(stdout), stderr: "", timedOut: false, ms: 1 });
  const no = (stderr, code = 1) => ({ code, stdout: "", stderr, timedOut: false, ms: 1 });
  const run = async (cmd, args, opts) => {
    if (cmd !== "gh") return runProcess(cmd, args, opts);
    calls.push(args);
    const [a, b] = args;
    if (a === "pr" && b === "view") {
      if (pendingUpdate && pendingUpdate.lag-- <= 0) {
        state.parents[UPDATED_HEAD] = [pendingUpdate.from, BASE_TIP];
        state.pr = { ...state.pr, headRefOid: UPDATED_HEAD, mergeStateStatus: "CLEAN" };
        pendingUpdate = null;
      }
      // Another PR number gets the same PR under that number (a second PR of a group).
      const n = Number(args[2]);
      return ok(Number.isInteger(n) && n !== state.pr.number ? { ...state.pr, number: n, url: `https://github.com/${REPO}/pull/${n}` } : state.pr);
    }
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
      const url = args.find((x) => /^repos\//.test(x)) ?? args[1];
      if (/\/pulls\/\d+\/update-branch$/.test(url)) {
        if (state.updateBranchError) return no(state.updateBranchError, 1);
        pendingUpdate = { from: state.pr.headRefOid, lag: state.updateBranchLag ?? 0 };
        return ok({ message: "Updating pull request branch." });
      }
      // `--jq` projects a commit's parents and committer (GitHub's own merges are committed by `web-flow`).
      const commit = /\/commits\/([0-9a-f]{40})$/.exec(url);
      if (commit) return ok({ parents: state.parents[commit[1]] ?? [], committer: state.committers?.[commit[1]] ?? "web-flow" });
      // The base compared with a commit: identical to its tip, ahead of one of its earlier commits, else diverged.
      const compare = /\/compare\/([0-9a-f]{40})\.\.\.(.+)$/.exec(url);
      if (compare) return ok(compare[1] === BASE_TIP ? "identical" : (state.baseAncestors ?? []).includes(compare[1]) ? "ahead" : "diverged");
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
