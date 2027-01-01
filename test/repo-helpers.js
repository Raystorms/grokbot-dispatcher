// Real git repositories in a temp folder for the gate, sync and merge tests: a bare `origin.git`, its clone `app`
// (main checkout, on main) and a bot worktree `app-wt-CoreBot-1` on `feature`, plus a fake `gh` that answers as
// GitHub would for one pull request.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runProcess } from "../lib/repo/run.js";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Alex",
  GIT_AUTHOR_EMAIL: "alex@example.com",
  GIT_COMMITTER_NAME: "Alex",
  GIT_COMMITTER_EMAIL: "alex@example.com",
  GIT_CONFIG_NOSYSTEM: "1",
};

export const gitIn = (cwd, ...args) => execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** Commit a file change in `cwd` (and push it when `push` names the branch). */
export function commitFile(cwd, file, text, { push } = {}) {
  writeFileSync(path.join(cwd, file), text);
  gitIn(cwd, "add", file);
  gitIn(cwd, "commit", "-q", "-m", `change ${file}`);
  if (push) gitIn(cwd, "push", "-q", "origin", push);
  return gitIn(cwd, "rev-parse", "HEAD");
}

/** A node test script that prints the runner's TAP summary (`counts`) and exits `code`. */
export const testScript = ({ tests = 3, pass = 3, fail = 0, code = 0 } = {}) =>
  `node -e "console.log('# tests ${tests}');console.log('# pass ${pass}');console.log('# fail ${fail}');process.exit(${code})"`;

/**
 * The repositories. `scripts.test` goes into package.json (null: none). Returns the paths and the feature head.
 * @param {{ test?: string | null }} [opts]
 */
export function makeRepos({ test = testScript() } = {}) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "gd-repo-")));
  const origin = path.join(root, "origin.git");
  const app = path.join(root, "app");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin], { env: GIT_ENV });
  execFileSync("git", ["clone", "-q", origin, app], { env: GIT_ENV, stdio: "ignore" });
  gitIn(app, "checkout", "-q", "-b", "main");
  writeFileSync(path.join(app, "package.json"), JSON.stringify({ name: "app", private: true, scripts: test ? { test } : {} }, null, 2));
  writeFileSync(path.join(app, ".gitignore"), "ignored.txt\n");
  gitIn(app, "add", ".");
  gitIn(app, "commit", "-q", "-m", "start");
  gitIn(app, "push", "-q", "-u", "origin", "main");
  const wt = path.join(root, "app-wt-CoreBot-1");
  gitIn(app, "worktree", "add", "-q", "-b", "feature", wt, "main");
  const head = commitFile(wt, "feature.txt", "feature\n");
  gitIn(wt, "push", "-q", "-u", "origin", "feature");
  const home = path.join(root, "home");
  mkdirSync(path.join(home, ".grokbot-dispatcher"), { recursive: true });
  return { root, origin, app, wt, head, home };
}

/**
 * A `run` for the repo commands' deps: `gh` answered by `pr` (the PR's fields; a function of the call count for a
 * PR that changes) and `onMerge`, everything else run for real. `calls` lists the gh calls.
 */
export function fakeGh(pr, { onMerge = () => ({ code: 0, stdout: "", stderr: "" }), allowed = ["merge", "squash", "rebase"] } = {}) {
  const calls = [];
  let views = 0;
  const run = async (cmd, args, opts) => {
    if (cmd !== "gh") return runProcess(cmd, args, opts);
    calls.push(args);
    const answer = (r) => ({ stdout: "", stderr: "", timedOut: false, ms: 1, ...r });
    if (args[0] === "pr" && args[1] === "view") {
      const fields = typeof pr === "function" ? pr(views++) : pr;
      return answer({ code: 0, stdout: JSON.stringify(fields) });
    }
    if (args[0] === "pr" && args[1] === "merge") return answer(onMerge(args));
    // The repository's merge settings (`gh repo view --json …Allowed`); `allowed: null`: gh can't read them.
    if (args[0] === "repo" && args[1] === "view") {
      if (allowed === null) return answer({ code: 1, stderr: "HTTP 502" });
      return answer({ code: 0, stdout: JSON.stringify({ mergeCommitAllowed: allowed.includes("merge"), squashMergeAllowed: allowed.includes("squash"), rebaseMergeAllowed: allowed.includes("rebase") }) });
    }
    return answer({ code: 1, stderr: `unexpected gh ${args.join(" ")}` });
  };
  return { run, calls };
}

/** The PR's fields as `gh pr view --json` gives them. */
export const prFields = (head, o = {}) => ({
  number: 7,
  url: "https://github.com/example/app/pull/7",
  state: "OPEN",
  isDraft: false,
  headRefName: "feature",
  headRefOid: head,
  baseRefName: "main",
  mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN",
  mergeCommit: null,
  mergedAt: null,
  ...o,
});

/** A new commit on origin/main, pushed from the bot's worktree `r.wt`; returns it. */
export function landOnMain(r, file = "landed.txt") {
  const sha = commitFile(r.wt, file, "x\n");
  gitIn(r.wt, "push", "-q", "origin", "HEAD:main");
  return sha;
}

/** What `fn` rejects with (the test fails when it does not reject). */
export const refusal = async (fn) => {
  try {
    await fn();
  } catch (e) {
    return e;
  }
  assert.fail("expected a refusal");
};

/** Deps that make a gate quick, blind to the machine's own processes, and out of its compute queue. */
export const quick = { sleep: async () => {}, settleMs: 0, scan: async () => [], computeSettings: { enabled: false }, computeFile: path.join(tmpdir(), "gd-no-compute-queue.json") };
