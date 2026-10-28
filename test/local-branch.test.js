import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  planLocalBranchCheckout,
  prepareLocalBranchForLaunch,
  assertCleanProjectCheckout,
  executeLocalBranchPlan,
} from "../lib/worktree/local-branch.js";

function mockGit(responses) {
  const calls = [];
  const spawnSync = (cmd, args) => {
    if (cmd !== "git") {
      return { status: 1, stdout: "", stderr: `unexpected cmd: ${cmd}` };
    }
    calls.push(args);
    const key = args.join(" ");
    const handler = responses[key];
    if (handler) return typeof handler === "function" ? handler(args) : handler;
    return { status: 1, stdout: "", stderr: `unexpected: ${key}` };
  };
  return { spawnSync, calls };
}

describe("local branch checkout for launch", () => {
  it("plans switch for existing local branch", () => {
    const plan = planLocalBranchCheckout({
      branchName: "feature/x",
      defaultBranch: "main",
      hasLocalBranch: true,
      hasRemoteBranch: false,
    });
    assert.equal(plan.branch, "feature/x");
    assert.deepEqual(plan.steps, [
      { cmd: "fetch", args: ["origin"] },
      { cmd: "switch", args: ["feature/x"] },
    ]);
  });

  it("plans switch for existing remote branch", () => {
    const plan = planLocalBranchCheckout({
      branchName: "feature/y",
      defaultBranch: "develop",
      hasLocalBranch: false,
      hasRemoteBranch: true,
    });
    assert.deepEqual(plan.steps[1], { cmd: "switch", args: ["feature/y"] });
  });

  it("plans create from origin default when branch is new", () => {
    const plan = planLocalBranchCheckout({
      branchName: "feature/new",
      defaultBranch: "main",
      hasLocalBranch: false,
      hasRemoteBranch: false,
    });
    assert.deepEqual(plan.steps[1], {
      cmd: "switch",
      args: ["-c", "feature/new", "origin/main"],
    });
  });

  it("executes new branch plan against mocked git", () => {
    const { spawnSync, calls } = mockGit({
      "switch -c feature/new origin/main": { status: 0, stdout: "" },
    });
    executeLocalBranchPlan(
      {
        steps: [{ cmd: "switch", args: ["-c", "feature/new", "origin/main"] }],
      },
      "/repo",
      { spawnSync },
    );
    assert.deepEqual(calls, [["switch", "-c", "feature/new", "origin/main"]]);
  });

  it("prepareLocalBranchForLaunch creates new branch after fetch", async () => {
    const { spawnSync, calls } = mockGit({
      "--no-optional-locks status --porcelain": { status: 0, stdout: "" },
      "fetch origin": { status: 0, stdout: "" },
      "symbolic-ref refs/remotes/origin/HEAD": {
        status: 0,
        stdout: "refs/remotes/origin/main\n",
      },
      "rev-parse --verify refs/heads/feature/new": { status: 1, stdout: "", stderr: "" },
      "rev-parse --verify refs/remotes/origin/feature/new": { status: 1, stdout: "", stderr: "" },
      "switch -c feature/new origin/main": { status: 0, stdout: "" },
    });
    const result = await prepareLocalBranchForLaunch(
      {
        repoPath: "/repo",
        branchName: "feature/new",
        token: null,
        projectId: null,
      },
      { spawnSync },
    );
    assert.equal(result.branch, "feature/new");
    assert.ok(calls.some((c) => c[0] === "switch" && c.includes("-c")));
  });

  it("prepareLocalBranchForLaunch switches to existing local branch", async () => {
    const { spawnSync, calls } = mockGit({
      "--no-optional-locks status --porcelain": { status: 0, stdout: "" },
      "fetch origin": { status: 0, stdout: "" },
      "symbolic-ref refs/remotes/origin/HEAD": {
        status: 0,
        stdout: "refs/remotes/origin/develop\n",
      },
      "rev-parse --verify refs/heads/feature/exists": { status: 0, stdout: "abc\n" },
      "rev-parse --verify refs/remotes/origin/feature/exists": { status: 0, stdout: "def\n" },
      "switch feature/exists": { status: 0, stdout: "" },
    });
    const result = await prepareLocalBranchForLaunch(
      {
        repoPath: "/repo",
        branchName: "feature/exists",
        token: null,
        projectId: null,
      },
      { spawnSync },
    );
    assert.equal(result.branch, "feature/exists");
    assert.deepEqual(
      calls.filter((c) => c[0] === "switch"),
      [["switch", "feature/exists"]],
    );
  });

  it("refuses dirty checkout before fetch or switch", async () => {
    const { spawnSync, calls } = mockGit({
      "--no-optional-locks status --porcelain": { status: 0, stdout: " M file.txt\n" },
    });
    await assert.rejects(
      () =>
        prepareLocalBranchForLaunch(
          {
            repoPath: "/repo",
            branchName: "feature/x",
            token: null,
            projectId: null,
          },
          { spawnSync },
        ),
      /uncommitted changes/,
    );
    assert.deepEqual(calls, [["--no-optional-locks", "status", "--porcelain"]]);
  });

  it("assertCleanProjectCheckout throws on dirty tree", () => {
    const { spawnSync } = mockGit({
      "--no-optional-locks status --porcelain": { status: 0, stdout: "?? untracked.txt\n" },
    });
    assert.throws(() => assertCleanProjectCheckout("/repo", { spawnSync }), /uncommitted changes/);
  });

  it("refuses when project has thread with active turn", async () => {
    const { spawnSync } = mockGit({
      "--no-optional-locks status --porcelain": { status: 0, stdout: "" },
    });
    await assert.rejects(
      () =>
        prepareLocalBranchForLaunch(
          {
            repoPath: "/repo",
            branchName: "feature/x",
            token: "tok",
            projectId: "proj-1",
          },
          {
            spawnSync,
            shell: {
              threads: [{ id: "th_live", projectId: "proj-1", status: "active" }],
            },
            detailById: {
              th_live: {
                projection: {
                  runs: [{ id: "r1", status: "running" }],
                  runtimeRequests: [],
                  messages: [],
                },
              },
            },
          },
        ),
      /active turn/,
    );
  });
});
