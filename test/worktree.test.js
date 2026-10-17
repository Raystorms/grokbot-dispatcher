import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  worktreeNamePrefix,
  listBotWorktrees,
  planBotWorktree,
  isWorkingTreeClean,
  assertSafeToReuseWithDefault,
} from "../lib/worktree.js";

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

  it("reuses clean merged worktree", () => {
    const wtPath = "C:\\dev\\myrepo-wt-grok-1";
    const plan = planBotWorktree({
      repoPath: "C:\\dev\\myrepo",
      botName: "grok",
      branch: "feature/next",
      worktreeLines: [{ path: wtPath, branch: "refs/heads/feature/old" }],
      porcelain: { [wtPath]: "" },
      mergedBranches: { [wtPath]: ["feature/old", "main"] },
      unpushedLog: { [wtPath]: "" },
      defaultBranch: "main",
      busyPaths: new Set(),
    });
    assert.equal(plan.action, "reuse");
    assert.equal(plan.path, wtPath);
    assert.ok(isWorkingTreeClean(""));
  });
});
