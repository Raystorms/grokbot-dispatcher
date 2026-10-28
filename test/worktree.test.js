import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { planBotWorktree, isWorkingTreeClean, assertSafeToReuseWithDefault, canReuseExistingLocalBranch } from "../lib/worktree/plan.js";
import { worktreeNamePrefix, listBotWorktrees, parseBotWorktreeDirName, nextWorktreeIndex, normalizePathNative } from "../lib/worktree/paths.js";
import { executeWorktreePlan } from "../lib/worktree/git-runner.js";

const win = { caseInsensitive: true };

describe("worktree safety", () => {
  it("names bot worktrees", () => {
    assert.equal(worktreeNamePrefix("C:\\dev\\myrepo", "grok"), "myrepo-wt-grok-");
  });

  it("lists only matching bot folders", () => {
    const lines = [
      { path: "C:\\dev\\myrepo-wt-grok-1", branch: "refs/heads/feature/a" },
      { path: "C:\\dev\\myrepo-wt-other-1", branch: "refs/heads/x" },
    ];
    const list = listBotWorktrees(lines, "C:\\dev\\myrepo", "grok");
    assert.equal(list.length, 1);
    assert.equal(list[0].index, 1);
  });

  it("lists bot worktrees when repo basename casing differs (Windows)", () => {
    const lines = [
      {
        path: "D:\\Projects\\sample-app-wt-appbot-1",
        branch: "refs/heads/feature/old",
      },
      {
        path: "D:\\Projects\\sample-app-wt-appbot-2",
        branch: "refs/heads/feature/old2",
      },
    ];
    const list = listBotWorktrees(lines, "D:\\Projects\\Sample-app", "appbot", win);
    assert.equal(list.length, 2);
    assert.equal(list[0].index, 1);
    assert.equal(list[0].path, "D:\\Projects\\sample-app-wt-appbot-1");
  });

  it("parseBotWorktreeDirName is case-insensitive for repo basename on Windows", () => {
    assert.equal(
      parseBotWorktreeDirName("sample-app-wt-appbot-3", "D:\\Projects\\Sample-app", "appbot", win),
      3,
    );
    assert.equal(
      parseBotWorktreeDirName("Sample-app-wt-appbot-1", "D:\\Projects\\sample-app", "appbot", win),
      1,
    );
  });

  it("plans create when no reusable worktree", () => {
    const plan = planBotWorktree({
      repoPath: "C:\\dev\\myrepo",
      botName: "grok",
      branch: "feature/new",
      worktreeLines: [],
      porcelain: {},
      mergedBranches: {},
      unpushedLog: {},
      defaultBranch: "main",
      busyPaths: new Set(),
    });
    assert.equal(plan.action, "create");
    assert.match(plan.path, /myrepo-wt-grok-1$/);
    assert.deepEqual(plan.steps[0].args, [
      "add",
      plan.path,
      "-b",
      "feature/new",
      "origin/main",
    ]);
    assert.equal(plan.steps[0].createdBranch, "feature/new");
  });

  it("skips occupied index when folder exists with different casing", () => {
    const plan = planBotWorktree({
      repoPath: "D:\\Projects\\Sample-app",
      botName: "appbot",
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
    assert.match(plan.path, /Sample-app-wt-appbot-2$/);
  });

  it("reuses existing local branch instead of -b when safe", () => {
    const plan = planBotWorktree({
      repoPath: "C:\\dev\\myrepo",
      botName: "grok",
      branch: "feature/existing",
      worktreeLines: [],
      porcelain: {},
      mergedBranches: {},
      unpushedLog: {},
      defaultBranch: "main",
      busyPaths: new Set(),
      checkedOutBranches: new Set(),
      localBranchInfo: { atDefault: true, merged: false },
    });
    assert.equal(plan.action, "create");
    assert.deepEqual(plan.steps[0].args, ["add", plan.path, "feature/existing"]);
    assert.equal(plan.steps[0].createdBranch, null);
  });

  it("refuses a local branch that is checked out in another worktree instead of planning -b", () => {
    const input = {
      repoPath: "C:\\dev\\myrepo",
      botName: "grok",
      branch: "feature/existing",
      worktreeLines: [],
      porcelain: {},
      mergedBranches: {},
      unpushedLog: {},
      defaultBranch: "main",
      busyPaths: new Set(),
      checkedOutBranches: new Set(["feature/existing"]),
      localBranchInfo: { atDefault: true, merged: true },
    };
    assert.throws(() => planBotWorktree(input), (e) => e.code === "worktree-branch-checked-out" && Boolean(e.hint));
    // The user's own checkout (or another bot's worktree) is never offered as a --worktree-path.
    const other = normalizePathNative("C:/dev/other-checkout");
    input.worktreeLines = [{ path: other, branch: "refs/heads/feature/existing" }];
    assert.throws(
      () => planBotWorktree(input),
      (e) => e.code === "worktree-branch-checked-out" && !e.hint.includes("--worktree-path") && e.hint.includes(other),
    );
    const own = normalizePathNative("C:/dev/myrepo-wt-grok-1");
    input.worktreeLines = [{ path: own, branch: "refs/heads/feature/existing" }];
    assert.throws(
      () => planBotWorktree(input),
      (e) => e.code === "worktree-branch-checked-out" && e.hint.includes(`--worktree-path ${own}`),
    );
    // A path with a space is quoted, so the copied flags name the whole path.
    const spaced = normalizePathNative("C:/dev/my repo-wt-grok-1");
    assert.throws(
      () =>
        planBotWorktree({
          ...input,
          repoPath: "C:\\dev\\my repo",
          worktreeLines: [{ path: spaced, branch: "refs/heads/feature/existing" }],
        }),
      (e) => e.hint.includes(`--worktree-path '${spaced}' --branch feature/existing`),
    );
  });

  it("refuses a local branch with commits of its own instead of planning -b", () => {
    assert.throws(
      () =>
        planBotWorktree({
          repoPath: "C:\\dev\\myrepo",
          botName: "grok",
          branch: "feature/work",
          worktreeLines: [],
          porcelain: {},
          mergedBranches: {},
          unpushedLog: {},
          defaultBranch: "main",
          busyPaths: new Set(),
          localBranchInfo: { atDefault: false, merged: false },
          remoteBranchExists: true,
        }),
      (e) => e.code === "worktree-branch-exists" && /origin\/main/.test(e.message),
    );
  });

  it("refuses a branch that exists only on origin instead of rebuilding it from the default branch", () => {
    assert.throws(
      () =>
        planBotWorktree({
          repoPath: "C:\\dev\\myrepo",
          botName: "grok",
          branch: "feature/pr-42",
          worktreeLines: [],
          porcelain: {},
          mergedBranches: {},
          unpushedLog: {},
          defaultBranch: "main",
          busyPaths: new Set(),
          localBranchInfo: null,
          remoteBranchExists: true,
        }),
      (e) => e.code === "worktree-branch-exists" && e.hint.includes("origin/feature/pr-42"),
    );
  });

  it("canReuseExistingLocalBranch requires not checked out and merged or at default", () => {
    assert.equal(
      canReuseExistingLocalBranch({
        branchName: "feature/x",
        checkedOutBranches: new Set(),
        localBranchInfo: { atDefault: false, merged: true },
      }),
      true,
    );
    assert.equal(
      canReuseExistingLocalBranch({
        branchName: "feature/x",
        checkedOutBranches: new Set(["feature/x"]),
        localBranchInfo: { atDefault: true, merged: true },
      }),
      false,
    );
  });

  it("refuses dirty reuse", () => {
    assert.throws(
      () =>
        assertSafeToReuseWithDefault({
          wtPath: "C:\\dev\\myrepo-wt-grok-1",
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
    const wtPath = "D:\\Projects\\sample-app-wt-appbot-1";
    const plan = planBotWorktree({
      repoPath: "D:\\Projects\\Sample-app",
      botName: "appbot",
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
    const wtPath = "D:\\Projects\\sample-app-wt-appbot-1";
    const plan = planBotWorktree({
      repoPath: "D:\\Projects\\Sample-app",
      botName: "appbot",
      branch: "feature/next",
      worktreeLines: [
        { path: wtPath, branch: "refs/heads/feature/old" },
        { path: "D:\\Projects\\sample-app-wt-appbot-2", branch: "refs/heads/feature/old2" },
      ],
      porcelain: { [wtPath]: "", "D:\\Projects\\sample-app-wt-appbot-2": "" },
      mergedBranches: {
        [wtPath]: ["feature/old", "master"],
        "D:\\Projects\\sample-app-wt-appbot-2": ["feature/old2", "master"],
      },
      unpushedLog: { [wtPath]: "", "D:\\Projects\\sample-app-wt-appbot-2": "" },
      defaultBranch: "master",
      busyPaths: new Set(["D:/Projects/sample-app-wt-appbot-1"]),
      pathReasons: new Map([["D:/Projects/sample-app-wt-appbot-1", "logged thread busy"]]),
      pathOptions: win,
    });
    assert.equal(plan.action, "reuse");
    assert.match(plan.path, /appbot-2$/);
  });

  it("reuses clean merged worktree (reports git path casing)", () => {
    const wtPath = "D:\\Projects\\sample-app-wt-appbot-1";
    const plan = planBotWorktree({
      repoPath: "D:\\Projects\\Sample-app",
      botName: "appbot",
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

  it("reuses a free worktree for an existing merged local branch with switch, not switch -c", () => {
    const wtPath = "D:\\Projects\\sample-app-wt-appbot-1";
    const plan = planBotWorktree({
      repoPath: "D:\\Projects\\Sample-app",
      botName: "appbot",
      branch: "fix/old",
      worktreeLines: [{ path: wtPath, branch: "refs/heads/feature/old" }],
      porcelain: { [wtPath]: "" },
      mergedBranches: { [wtPath]: ["feature/old", "master"] },
      unpushedLog: { [wtPath]: "" },
      defaultBranch: "master",
      busyPaths: new Set(),
      localBranchInfo: { atDefault: false, merged: true },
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
  function fakeGit({ existsBefore, makesBranch }) {
    const calls = [];
    let exists = existsBefore;
    const spawnSync = (cmd, args) => {
      calls.push(args);
      if (args[0] === "rev-parse") return { status: exists ? 0 : 1, stdout: "", stderr: "" };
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
        args: ["add", "C:\\dev\\myrepo-wt-grok-1", "-b", "feature/x", "origin/main"],
        cwd: "C:\\dev\\myrepo",
        createdBranch: "feature/x",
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

  it("deletes nothing when the failed add made no branch", () => {
    const { calls, spawnSync } = fakeGit({ existsBefore: false, makesBranch: false });
    assert.throws(() => executeWorktreePlan(plan, { spawnSync }), /worktree add failed/);
    assert.equal(deleted(calls), false);
  });
});
