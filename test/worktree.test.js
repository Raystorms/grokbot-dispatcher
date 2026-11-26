import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { planBotWorktree, explainBotWorktrees, isWorkingTreeClean, assertSafeToReuseWithDefault } from "../lib/worktree/plan.js";
import { worktreeNamePrefix, listBotWorktrees, parseBotWorktreeDirName, nextWorktreeIndex } from "../lib/worktree/paths.js";
import { normalizePathNative } from "../lib/fs-paths.js";
import { executeWorktreePlan } from "../lib/worktree/git-runner.js";

const win = { caseInsensitive: true };

/** gatherBranchTarget's result: by default the branch exists nowhere and the target is origin/main at c1. */
function target(overrides = {}) {
  return {
    branch: null,
    target: "origin/main",
    targetSha: "c1",
    explicitBase: false,
    localSha: null,
    remoteRef: null,
    remoteSha: null,
    relation: null,
    checkedOutAt: null,
    ...overrides,
  };
}

describe("worktree safety", () => {
  it("names bot worktrees", () => {
    assert.equal(worktreeNamePrefix("C:\\dev\\myrepo", "CoreBot"), "myrepo-wt-CoreBot-");
  });

  it("lists only matching bot folders", () => {
    const lines = [
      { path: "C:\\dev\\myrepo-wt-CoreBot-1", branch: "refs/heads/feature/a" },
      { path: "C:\\dev\\myrepo-wt-other-1", branch: "refs/heads/x" },
    ];
    const list = listBotWorktrees(lines, "C:\\dev\\myrepo", "CoreBot");
    assert.equal(list.length, 1);
    assert.equal(list[0].index, 1);
  });

  it("lists bot worktrees when repo basename casing differs (Windows)", () => {
    const lines = [
      {
        path: "D:\\Projects\\sample-app-wt-GuideBot-1",
        branch: "refs/heads/feature/old",
      },
      {
        path: "D:\\Projects\\sample-app-wt-GuideBot-2",
        branch: "refs/heads/feature/old2",
      },
    ];
    const list = listBotWorktrees(lines, "D:\\Projects\\Sample-app", "GuideBot", win);
    assert.equal(list.length, 2);
    assert.equal(list[0].index, 1);
    assert.equal(list[0].path, "D:\\Projects\\sample-app-wt-GuideBot-1");
  });

  it("parseBotWorktreeDirName is case-insensitive for repo basename on Windows", () => {
    assert.equal(
      parseBotWorktreeDirName("sample-app-wt-GuideBot-3", "D:\\Projects\\Sample-app", "GuideBot", win),
      3,
    );
    assert.equal(
      parseBotWorktreeDirName("Sample-app-wt-GuideBot-1", "D:\\Projects\\sample-app", "GuideBot", win),
      1,
    );
  });

  it("plans create when no reusable worktree", () => {
    const plan = planBotWorktree({
      repoPath: "C:\\dev\\myrepo",
      worktreeTag: "CoreBot",
      branch: "feature/new",
      worktreeLines: [],
      porcelain: {},
      mergedBranches: {},
      unpushedLog: {},
      defaultBranch: "main",
      busyPaths: new Set(),
    });
    assert.equal(plan.action, "create");
    assert.match(plan.path, /myrepo-wt-CoreBot-1$/);
    // A new branch starts at the target and tracks nothing (not origin/main).
    assert.deepEqual(plan.steps[0].args, ["add", "--no-track", "-b", "feature/new", plan.path, "origin/main"]);
    assert.equal(plan.steps[0].createdBranch, "feature/new");
    assert.equal(plan.base, "origin/main");
    assert.equal(plan.fastForward, false);
  });

  it("skips occupied index when folder exists with different casing", () => {
    const plan = planBotWorktree({
      repoPath: "D:\\Projects\\Sample-app",
      worktreeTag: "GuideBot",
      branch: "feature/x",
      worktreeLines: [],
      porcelain: {},
      mergedBranches: {},
      unpushedLog: {},
      defaultBranch: "master",
      busyPaths: new Set(),
      occupiedIndices: [1],
      pathOptions: win,
    });
    assert.equal(plan.action, "create");
    assert.match(plan.path, /Sample-app-wt-GuideBot-2$/);
  });

  it("checks out an existing local branch without -b, and fast-forwards it when it is behind", () => {
    const base = { repoPath: "C:\\dev\\myrepo", worktreeTag: "CoreBot", branch: "feature/existing", worktreeLines: [], porcelain: {}, mergedBranches: {}, unpushedLog: {}, defaultBranch: "main", busyPaths: new Set() };
    const atTarget = planBotWorktree({ ...base, branchTarget: target({ branch: "feature/existing", localSha: "c1", relation: "equal" }) });
    assert.equal(atTarget.action, "create");
    assert.deepEqual(atTarget.steps.map((st) => st.args), [["add", atTarget.path, "feature/existing"]]);
    assert.equal(atTarget.steps[0].createdBranch, null);
    assert.equal(atTarget.steps[0].startSha, undefined);

    const behind = planBotWorktree({ ...base, branchTarget: target({ branch: "feature/existing", localSha: "c0", relation: "behind" }) });
    assert.deepEqual(behind.steps.map((st) => [st.cmd, ...st.args]), [
      ["worktree", "add", behind.path, "feature/existing"],
      ["merge", "--ff-only", "c1"],
    ]);
    assert.equal(behind.steps[1].cwd, behind.path);
    assert.equal(behind.fastForward, true);
  });

  it("keeps an existing branch with commits of its own as it is: ahead is fine, diverged says baseIgnored, and --base refuses", () => {
    const base = { repoPath: "C:\\dev\\myrepo", worktreeTag: "CoreBot", branch: "feature/work", worktreeLines: [], porcelain: {}, mergedBranches: {}, unpushedLog: {}, defaultBranch: "main", busyPaths: new Set() };
    const ahead = planBotWorktree({ ...base, branchTarget: target({ branch: "feature/work", localSha: "c2", relation: "ahead" }) });
    assert.deepEqual(ahead.steps.map((st) => st.cmd), ["worktree"]);
    assert.equal(ahead.baseIgnoredReason, undefined);

    const diverged = planBotWorktree({ ...base, branchTarget: target({ branch: "feature/work", localSha: "c2", relation: "diverged" }) });
    assert.deepEqual(diverged.steps.map((st) => st.args), [["add", diverged.path, "feature/work"]]);
    assert.match(diverged.baseIgnoredReason, /kept as it is/);

    assert.throws(
      () => planBotWorktree({ ...base, branchTarget: target({ branch: "feature/work", localSha: "c2", relation: "diverged", explicitBase: true, target: "origin/release" }) }),
      (e) => e.code === "worktree-not-fast-forward" && /origin\/release/.test(e.message) && /--base/.test(e.hint),
    );
  });

  it("makes a branch that exists only on origin track origin/<branch>", () => {
    const plan = planBotWorktree({
      repoPath: "C:\\dev\\myrepo",
      worktreeTag: "CoreBot",
      branch: "feature/pr-42",
      branchTarget: target({ branch: "feature/pr-42", target: "origin/feature/pr-42", targetSha: "c9", remoteRef: "origin/feature/pr-42", remoteSha: "c9", relation: "equal" }),
      worktreeLines: [],
      porcelain: {},
      mergedBranches: {},
      unpushedLog: {},
      defaultBranch: "main",
      busyPaths: new Set(),
    });
    assert.deepEqual(plan.steps[0].args, ["add", "--track", "-b", "feature/pr-42", plan.path, "refs/remotes/origin/feature/pr-42"]);
    assert.equal(plan.steps[0].createdBranch, "feature/pr-42");
    assert.equal(plan.steps[0].startSha, "c9");
    assert.equal(plan.base, "origin/feature/pr-42");
  });

  it("refuses a branch checked out in a worktree that is not this bot's", () => {
    const other = normalizePathNative("C:/dev/other-checkout");
    assert.throws(
      () =>
        planBotWorktree({
          repoPath: "C:\\dev\\myrepo",
          worktreeTag: "CoreBot",
          branch: "feature/existing",
          branchTarget: target({ branch: "feature/existing", localSha: "c1", relation: "equal", checkedOutAt: { path: other, clean: null } }),
          worktreeLines: [{ path: other, branch: "refs/heads/feature/existing" }],
          porcelain: {},
          mergedBranches: {},
          unpushedLog: {},
          defaultBranch: "main",
          busyPaths: new Set(),
        }),
      (e) => e.code === "worktree-branch-checked-out" && e.worktreePath === other && e.hint.includes(other) && !e.hint.includes("--worktree-path"),
    );
  });

  it("never plans a fast-forward on a branch that is not behind", () => {
    for (const relation of ["equal", "ahead", "diverged"]) {
      const plan = planBotWorktree({
        repoPath: "C:\\dev\\myrepo",
        worktreeTag: "CoreBot",
        branch: "feature/x",
        branchTarget: target({ branch: "feature/x", localSha: "c0", relation }),
        worktreeLines: [],
        porcelain: {},
        mergedBranches: {},
        unpushedLog: {},
        defaultBranch: "main",
        busyPaths: new Set(),
      });
      assert.equal(plan.steps.some((st) => st.cmd === "merge"), false, relation);
    }
  });

  it("refuses dirty reuse", () => {
    assert.throws(
      () =>
        assertSafeToReuseWithDefault({
          wtPath: "C:\\dev\\myrepo-wt-CoreBot-1",
          porcelain: " M file.txt\n",
          unpushedLog: "",
          mergedBranches: ["feature/old"],
          branch: "feature/old",
          defaultBranch: "main",
        }),
      /uncommitted/,
    );
  });

  it("reuses worktree when branch merged via merge commit (merge-base ancestor)", () => {
    const wtPath = "D:\\Projects\\sample-app-wt-GuideBot-1";
    const plan = planBotWorktree({
      repoPath: "D:\\Projects\\Sample-app",
      worktreeTag: "GuideBot",
      branch: "feature/next",
      worktreeLines: [{ path: wtPath, branch: "refs/heads/feature/old" }],
      porcelain: { [wtPath]: "" },
      mergedBranches: { [wtPath]: ["master"] },
      branchAncestorMerged: { [wtPath]: true },
      unpushedLog: { [wtPath]: "" },
      defaultBranch: "master",
      busyPaths: new Set(),
      pathOptions: win,
    });
    assert.equal(plan.action, "reuse");
  });

  it("skips busy worktree when log path uses mixed slashes", () => {
    const wtPath = "D:\\Projects\\sample-app-wt-GuideBot-1";
    const plan = planBotWorktree({
      repoPath: "D:\\Projects\\Sample-app",
      worktreeTag: "GuideBot",
      branch: "feature/next",
      worktreeLines: [
        { path: wtPath, branch: "refs/heads/feature/old" },
        { path: "D:\\Projects\\sample-app-wt-GuideBot-2", branch: "refs/heads/feature/old2" },
      ],
      porcelain: { [wtPath]: "", "D:\\Projects\\sample-app-wt-GuideBot-2": "" },
      mergedBranches: {
        [wtPath]: ["feature/old", "master"],
        "D:\\Projects\\sample-app-wt-GuideBot-2": ["feature/old2", "master"],
      },
      unpushedLog: { [wtPath]: "", "D:\\Projects\\sample-app-wt-GuideBot-2": "" },
      defaultBranch: "master",
      busyPaths: new Set(["D:/Projects/sample-app-wt-GuideBot-1"]),
      pathReasons: new Map([["D:/Projects/sample-app-wt-GuideBot-1", "logged thread busy"]]),
      pathOptions: win,
    });
    assert.equal(plan.action, "reuse");
    assert.match(plan.path, /GuideBot-2$/);
  });

  it("reuses clean merged worktree (reports git path casing)", () => {
    const wtPath = "D:\\Projects\\sample-app-wt-GuideBot-1";
    const plan = planBotWorktree({
      repoPath: "D:\\Projects\\Sample-app",
      worktreeTag: "GuideBot",
      branch: "feature/next",
      worktreeLines: [{ path: wtPath, branch: "refs/heads/feature/old" }],
      porcelain: { [wtPath]: "" },
      mergedBranches: { [wtPath]: ["feature/old", "master"] },
      unpushedLog: { [wtPath]: "" },
      defaultBranch: "master",
      busyPaths: new Set(),
      pathOptions: win,
    });
    assert.equal(plan.action, "reuse");
    assert.equal(plan.path, wtPath);
    assert.ok(isWorkingTreeClean(""));
  });

  it("reuses a clean detached worktree whose HEAD is in the default branch, and keeps one with commits of its own", () => {
    const wtPath = "/Users/me/dev/myrepo-wt-CoreBot-1";
    const input = (log) => ({
      repoPath: "/Users/me/dev/myrepo",
      worktreeTag: "CoreBot",
      branch: "feature/next",
      worktreeLines: [{ path: wtPath, detached: true }],
      porcelain: { [wtPath]: "" },
      mergedBranches: { [wtPath]: ["main"] },
      branchAncestorMerged: { [wtPath]: false },
      unpushedLog: { [wtPath]: log },
      defaultBranch: "main",
      busyPaths: new Set(),
    });
    const merged = planBotWorktree(input(""));
    assert.equal(merged.action, "reuse");
    assert.equal(merged.path, wtPath);
    // No old branch to delete after the switch.
    assert.ok(!merged.steps.some((st) => st.cmd === "branch"));

    assert.equal(explainBotWorktrees(input(""))[0].reusable, true);

    const ahead = planBotWorktree(input("abc123 work not in main\n"));
    assert.equal(ahead.action, "create");
    const [entry] = explainBotWorktrees(input("abc123 work not in main\n"));
    assert.equal(entry.reusable, false);
    assert.match(entry.reason, /commits on HEAD not in origin\/main/);
  });

  it("reuses a free worktree: switch to an existing branch (then fast-forward), track origin/<branch>, or a new branch with no upstream", () => {
    const wtPath = "D:\\Projects\\sample-app-wt-GuideBot-1";
    const input = (branch, branchTarget) => ({
      repoPath: "D:\\Projects\\Sample-app",
      worktreeTag: "GuideBot",
      branch,
      branchTarget,
      worktreeLines: [{ path: wtPath, branch: "refs/heads/feature/old" }],
      porcelain: { [wtPath]: "" },
      mergedBranches: { [wtPath]: ["feature/old", "master"] },
      unpushedLog: { [wtPath]: "" },
      defaultBranch: "master",
      busyPaths: new Set(),
      pathOptions: win,
    });
    const steps = (plan) => plan.steps.map((st) => [st.cmd, ...st.args]);
    const existing = planBotWorktree(input("fix/old", target({ branch: "fix/old", target: "origin/master", localSha: "c0", relation: "behind" })));
    assert.equal(existing.action, "reuse");
    assert.deepEqual(steps(existing), [["switch", "fix/old"], ["merge", "--ff-only", "c1"], ["branch", "-d", "feature/old"]]);
    const tracked = planBotWorktree(input("feature/pr-42", target({ branch: "feature/pr-42", target: "origin/feature/pr-42", targetSha: "c9", remoteSha: "c9", relation: "equal" })));
    assert.deepEqual(steps(tracked)[0], ["switch", "--track", "-c", "feature/pr-42", "refs/remotes/origin/feature/pr-42"]);
    const fresh = planBotWorktree(input("feature/new", target({ branch: "feature/new", target: "origin/release", explicitBase: true })));
    assert.deepEqual(steps(fresh)[0], ["switch", "--no-track", "-c", "feature/new", "c1"]);
    assert.equal(fresh.base, "origin/release");
    // No fetch step: the command fetched once before planning.
    assert.equal(fresh.steps.some((st) => st.cmd === "fetch"), false);
  });

  it("reuses a free worktree for an existing merged local branch with switch, not switch -c", () => {
    const wtPath = "D:\\Projects\\sample-app-wt-GuideBot-1";
    const plan = planBotWorktree({
      repoPath: "D:\\Projects\\Sample-app",
      worktreeTag: "GuideBot",
      branch: "fix/old",
      worktreeLines: [{ path: wtPath, branch: "refs/heads/feature/old" }],
      porcelain: { [wtPath]: "" },
      mergedBranches: { [wtPath]: ["feature/old", "master"] },
      unpushedLog: { [wtPath]: "" },
      defaultBranch: "master",
      busyPaths: new Set(),
      branchTarget: target({ branch: "fix/old", target: "origin/master", localSha: "c1", relation: "equal" }),
      pathOptions: win,
    });
    assert.equal(plan.action, "reuse");
    assert.deepEqual(plan.steps.find((st) => st.cmd === "switch").args, ["fix/old"]);
  });

  it("nextWorktreeIndex skips additional occupied slots", () => {
    assert.equal(nextWorktreeIndex([{ index: 1 }], [2]), 3);
    assert.equal(nextWorktreeIndex([], [1]), 2);
  });
});

describe("executeWorktreePlan worktree add cleanup", () => {
  /** Fake git where `worktree add` makes the branch (when `makesBranch`) and then fails. */
  function fakeGit({ existsBefore, makesBranch, sha = "c1" }) {
    const calls = [];
    let exists = existsBefore;
    const spawnSync = (cmd, args) => {
      calls.push(args);
      if (args[0] === "rev-parse") return { status: exists ? 0 : 1, stdout: exists ? `${sha}\n` : "", stderr: "" };
      if (args[0] === "worktree") {
        if (makesBranch) exists = true;
        return { status: 1, stdout: "", stderr: "fatal: already exists" };
      }
      return { status: 0, stdout: "", stderr: "" };
    };
    return { calls, spawnSync };
  }
  const plan = {
    steps: [
      {
        cmd: "worktree",
        args: ["add", "C:\\dev\\myrepo-wt-CoreBot-1", "-b", "feature/x", "origin/main"],
        cwd: "C:\\dev\\myrepo",
        createdBranch: "feature/x",
        startSha: "c1",
      },
    ],
  };
  const deleted = (calls) => calls.some((a) => a[0] === "branch" && a[1] === "-d" && a[2] === "feature/x");

  it("deletes a branch this run's worktree add made before it failed", () => {
    const { calls, spawnSync } = fakeGit({ existsBefore: false, makesBranch: true });
    assert.throws(() => executeWorktreePlan(plan, { spawnSync }), /worktree add failed.*Removed branch feature\/x/);
    assert.ok(deleted(calls));
  });

  it("never deletes a branch that existed before the step", () => {
    const { calls, spawnSync } = fakeGit({ existsBefore: true, makesBranch: false });
    assert.throws(
      () => executeWorktreePlan(plan, { spawnSync }),
      (e) => /worktree add failed/.test(e.message) && !/Removed branch|Could not remove/.test(e.message),
    );
    assert.equal(deleted(calls), false);
  });

  it("never deletes a branch that appeared meanwhile at another commit", () => {
    const { calls, spawnSync } = fakeGit({ existsBefore: false, makesBranch: true, sha: "c7" });
    assert.throws(() => executeWorktreePlan(plan, { spawnSync }), (e) => !/Removed branch/.test(e.message));
    assert.equal(deleted(calls), false);
  });

  it("deletes nothing when the failed add made no branch", () => {
    const { calls, spawnSync } = fakeGit({ existsBefore: false, makesBranch: false });
    assert.throws(() => executeWorktreePlan(plan, { spawnSync }), /worktree add failed/);
    assert.equal(deleted(calls), false);
  });
});
