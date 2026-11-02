// `pr-status`: one read-only answer about a PR for a wake: its checks, a failed one's log and base record, its thread.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { THREAD_ID } from "./fixtures.js";
import { withHome } from "./cli-env.js";
import { guardChildProcesses } from "./helpers/child-guard.js";
import { makeRepos } from "./repo-helpers.js";
import { check, fakeCi, pr, REPO } from "./gh-ci-helpers.js";
import { run as prStatus } from "../lib/cli/commands/pr-status.js";
import { upsertThread } from "../lib/state/thread-store.js";

guardChildProcesses();

const BOT = "CoreBot";

describe("pr-status", () => {
  it("gives the PR's state, head, every check with required, a failed check's log and base record, and the thread that owns the branch", async () => {
    const r = makeRepos();
    const gh = fakeCi({
      pr: pr({ headRefOid: r.head }),
      checks: [check("build", "pass"), check("Seedcheck", "fail", { run: 5, job: 6 }), check("docs", "pending")],
      required: ["build", "Seedcheck"],
      logs: { 6: "test\tRun\t2026-11-03T09:00:00.0000000Z ##[group]setup\ntest\tRun\t2026-11-03T09:00:01.0000000Z assertion failed: seed 42\n" },
      base: { ["1".repeat(40)]: [{ name: "Seedcheck", conclusion: "success" }], ["2".repeat(40)]: [{ name: "Seedcheck", conclusion: "success" }] },
    });
    await withHome(r.home, async () => {
      upsertThread({ bot: BOT, threadId: THREAD_ID, backend: "t3", worktreePath: r.wt, branch: "feature", title: "CoreBot · Feature" });
      const out = await prStatus({ values: { pr: "7", "repo-path": r.app, bot: BOT } }, "pr-status", { run: gh.run, cwd: r.root });
      assert.equal(out.ok, true);
      assert.deepEqual([out.state, out.mergeable, out.base, out.head.ref, out.head.sha, out.repo], ["OPEN", "MERGEABLE", "main", "feature", r.head, REPO]);
      assert.deepEqual(out.checks.map((c) => [c.name, c.conclusion, c.required]), [["build", "pass", true], ["Seedcheck", "fail", true], ["docs", "pending", false]]);
      assert.deepEqual(out.checksSummary, { required: 2, passed: 1, failed: 1, pending: 0 });
      assert.equal(out.green, false);
      const failed = out.checks[1];
      assert.equal(failed.logExcerpt, "assertion failed: seed 42");
      assert.deepEqual([failed.onBase.runs, failed.onBase.passed, failed.onBase.flaky], [2, 2, false]);
      assert.match(failed.onBase.hint, /likely this PR/);
      assert.ok(gh.calls.filter((c) => /check-runs/.test(c[1] ?? "")).every((c) => c.includes("--jq")), "only the fields it needs: a full answer can outgrow the output kept (review fix)");
      assert.equal(out.thread.threadId, THREAD_ID, "the full id");
      assert.equal(out.thread.reportedCommit, r.head);
      assert.equal(out.thread.headMatches, true);
      assert.equal(gh.count("pr", "merge"), 0, "read only");
    });
  });

  it("says when the thread's branch tip isn't the PR's head, and counts every check when the base requires none", async () => {
    const r = makeRepos();
    const gh = fakeCi({ pr: pr({ headRefOid: "d".repeat(40) }), checks: [check("build", "pass"), check("lint", "pass")], required: [] });
    await withHome(r.home, async () => {
      upsertThread({ bot: BOT, threadId: THREAD_ID, backend: "t3", worktreePath: r.wt, branch: "feature" });
      const out = await prStatus({ values: { pr: "7", "repo-path": r.app, bot: BOT } }, "pr-status", { run: gh.run, cwd: r.root });
      assert.equal(out.requiredChecksSet, false);
      assert.deepEqual(out.checksSummary, { required: 2, passed: 2, failed: 0, pending: 0 });
      assert.equal(out.green, true);
      assert.equal(out.thread.headMatches, false);
    });
  });

  it("reads a PR with no checks yet by --repo, without a thread when no --bot is given", async () => {
    const r = makeRepos();
    const gh = fakeCi({ checks: [] });
    await withHome(r.home, async () => {
      const out = await prStatus({ values: { pr: "#7", repo: REPO } }, "pr-status", { run: gh.run, cwd: r.root });
      assert.deepEqual(out.checks, []);
      assert.deepEqual([out.green, out.noChecks], [null, true], "nothing to be green or red");
      assert.equal(Object.hasOwn(out, "thread"), false);
      assert.ok(gh.calls.every((c) => c[0] === "api" || c.includes("-R")), "every gh call names the repository");
    });
  });

  it("rejects a malformed --repo and --repo with --repo-path", async () => {
    await assert.rejects(() => prStatus({ values: { pr: "7", repo: "not a repo" } }, "pr-status", {}), /--repo/);
    await assert.rejects(() => prStatus({ values: { pr: "7", repo: REPO, "repo-path": "." } }, "pr-status", {}), /only one of/);
  });
});
