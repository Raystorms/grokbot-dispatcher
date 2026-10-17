import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  worktreeNamePrefix,
  listBotWorktrees,
  planBotWorktree,
  isWorkingTreeClean,
  assertSafeToReuseWithDefault,
  parseBotWorktreeDirName,
  nextWorktreeIndex,
  canReuseExistingLocalBranch,
} from "../lib/worktree.js";
import { executeWorktreePlan } from "../lib/git-runner.js";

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

  it("uses -b when local branch exists but is checked out elsewhere", () => {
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
      checkedOutBranches: new Set(["feature/existing"]),
      localBranchInfo: { atDefault: true, merged: true },
    });
    assert.equal(plan.steps[0].args[2], "-b");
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

  it("nextWorktreeIndex skips additional occupied slots", () => {
    assert.equal(nextWorktreeIndex([{ index: 1 }], [2]), 3);
    assert.equal(nextWorktreeIndex([], [1]), 2);
  });
});

describe("executeWorktreePlan worktree add cleanup", () => {
  it("deletes branch created with -b when worktree add fails", () => {
    const calls = [];
    const deps = {
      spawnSync: (cmd, args, _opts) => {
        calls.push({ cmd, args });
        if (cmd === "git" && args[0] === "worktree") {
          return { status: 1, stdout: "", stderr: "fatal: already exists" };
        }
        if (cmd === "git" && args[0] === "branch" && args[1] === "-d") {
          return { status: 0, stdout: "", stderr: "" };
        }
        return { status: 0, stdout: "", stderr: "" };
      },
    };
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
    assert.throws(() => executeWorktreePlan(plan, deps), /worktree add failed/);
    assert.ok(
      calls.some(
        (c) => c.cmd === "git" && c.args[0] === "branch" && c.args[1] === "-d" && c.args[2] === "feature/x",
      ),
    );
  });
});
