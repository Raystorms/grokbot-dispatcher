import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync as spawnSyncReal } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  planLocalBranchCheckout,
  prepareLocalBranchForLaunch,
  assertCleanProjectCheckout,
  executeLocalBranchPlan,
} from "../lib/worktree/local-branch.js";
import { assertNoActiveTurnOnProject } from "../lib/backend/t3/worktree-busy.js";
import { normalizePathNative } from "../lib/worktree/paths.js";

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

/** gatherBranchTarget's result: by default the branch exists nowhere and the target is origin/main at c1. */
function target(overrides = {}) {
  return {
    branch: "feature/x",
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

describe("local branch checkout for launch", () => {
  it("plans a switch to an existing local branch, then a fast-forward when it is behind", () => {
    assert.deepEqual(planLocalBranchCheckout(target({ localSha: "c1", relation: "equal" }), "main").steps, [
      { cmd: "switch", args: ["feature/x"] },
    ]);
    const behind = planLocalBranchCheckout(target({ localSha: "c0", relation: "behind" }), "main");
    assert.deepEqual(behind.steps, [
      { cmd: "switch", args: ["feature/x"] },
      { cmd: "merge", args: ["--ff-only", "c1"], branch: "feature/x" },
    ]);
    assert.equal(behind.fastForward, true);
  });

  it("plans only the fast-forward when the branch is checked out there already", () => {
    const plan = planLocalBranchCheckout(target({ localSha: "c0", relation: "behind", checkedOutAt: { path: "/Users/me/dev/myapp", clean: true } }), "feature/x");
    assert.deepEqual(plan.steps, [{ cmd: "merge", args: ["--ff-only", "c1"], branch: "feature/x" }]);
  });

  it("plans a tracking branch for one only on origin, and a branch with no upstream for a new one", () => {
    const tracked = planLocalBranchCheckout(target({ target: "origin/feature/x", targetSha: "c9", remoteSha: "c9", relation: "equal" }), "main");
    assert.deepEqual(tracked.steps, [{ cmd: "switch", args: ["--track", "-c", "feature/x", "refs/remotes/origin/feature/x"] }]);
    const fresh = planLocalBranchCheckout(target(), "main");
    assert.deepEqual(fresh.steps, [{ cmd: "switch", args: ["--no-track", "-c", "feature/x", "c1"] }]);
  });

  it("refuses a branch checked out in another worktree", () => {
    assert.throws(
      () => planLocalBranchCheckout(target({ localSha: "c1", relation: "equal", checkedOutAt: { path: "/Users/me/dev/myapp-wt-CoreBot-1", clean: null } }), "main"),
      (e) => e.code === "worktree-branch-checked-out" && e.hint.includes(`--worktree-path ${normalizePathNative("/Users/me/dev/myapp-wt-CoreBot-1")}`),
    );
  });

  it("keeps a diverged branch (baseIgnored) unless --base was given", () => {
    const kept = planLocalBranchCheckout(target({ localSha: "c2", relation: "diverged" }), "main");
    assert.deepEqual(kept.steps, [{ cmd: "switch", args: ["feature/x"] }]);
    assert.match(kept.baseIgnoredReason, /kept as it is/);
    const checkout = normalizePathNative("/Users/me/dev/myapp");
    assert.throws(
      () => planLocalBranchCheckout(target({ localSha: "c2", relation: "diverged", explicitBase: true }), "main", checkout),
      (e) => e.code === "worktree-not-fast-forward" && e.worktreePath === checkout && Boolean(e.hint),
    );
  });

  it("executes new branch plan against mocked git", () => {
    const { spawnSync, calls } = mockGit({
      "switch --no-track -c feature/new c1": { status: 0, stdout: "" },
    });
    executeLocalBranchPlan(
      {
        steps: [{ cmd: "switch", args: ["--no-track", "-c", "feature/new", "c1"] }],
      },
      "/repo",
      { spawnSync },
    );
    assert.deepEqual(calls, [["switch", "--no-track", "-c", "feature/new", "c1"]]);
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
            assertNoActiveTurn: assertNoActiveTurnOnProject,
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

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** origin (bare) and a clone `myapp` on main with one commit. */
function setupRepo() {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "gd-local-")));
  const origin = path.join(root, "origin.git");
  const repo = path.join(root, "myapp");
  git(root, "init", "--bare", "-q", "-b", "main", origin);
  git(root, "clone", "-q", origin, repo);
  for (const [k, v] of [["user.name", "t"], ["user.email", "t@example.com"], ["commit.gpgsign", "false"]]) git(repo, "config", k, v);
  writeFileSync(path.join(repo, "a.txt"), "a\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "init");
  git(repo, "push", "-q", "origin", "main");
  git(repo, "remote", "set-head", "origin", "main");
  return { root, repo };
}

/** A commit on `branch` made in a second clone and pushed, so the first clone's copy falls behind. */
function pushFromElsewhere(ctx, branch) {
  const other = path.join(ctx.root, `other-${Math.random().toString(16).slice(2)}`);
  git(ctx.root, "clone", "-q", "-b", branch, path.join(ctx.root, "origin.git"), other);
  for (const [k, v] of [["user.name", "t"], ["user.email", "t@example.com"], ["commit.gpgsign", "false"]]) git(other, "config", k, v);
  writeFileSync(path.join(other, "pushed.txt"), "from elsewhere\n");
  git(other, "add", ".");
  git(other, "commit", "-qm", "pushed from elsewhere");
  git(other, "push", "-q", "origin", branch);
  return git(other, "rev-parse", "HEAD");
}

const launchLocal = (repo, branchName, base, deps) =>
  prepareLocalBranchForLaunch({ repoPath: repo, branchName, base, token: null, projectId: null }, deps);

describe("launch --local --branch (real git)", () => {
  it("fast-forwards an existing local branch that is behind origin/<branch>", async () => {
    const ctx = setupRepo();
    git(ctx.repo, "switch", "-q", "-c", "feature/x");
    git(ctx.repo, "push", "-q", "-u", "origin", "feature/x");
    git(ctx.repo, "switch", "-q", "main");
    const pushed = pushFromElsewhere(ctx, "feature/x");

    const out = await launchLocal(ctx.repo, "feature/x");
    assert.equal(git(ctx.repo, "branch", "--show-current"), "feature/x");
    assert.equal(git(ctx.repo, "rev-parse", "HEAD"), pushed);
    assert.equal(out.fastForwarded, true);
    assert.equal(out.base, "origin/feature/x");
    assert.equal(out.headSha, pushed);
  });

  it("fast-forwards the branch the checkout is already on", async () => {
    const ctx = setupRepo();
    const pushed = pushFromElsewhere(ctx, "main");
    const out = await launchLocal(ctx.repo, "main");
    assert.equal(out.fastForwarded, true);
    assert.equal(git(ctx.repo, "rev-parse", "HEAD"), pushed);
  });

  it("does not fast-forward a checkout that got changes while it was being fetched", async () => {
    const ctx = setupRepo();
    const before = git(ctx.repo, "rev-parse", "HEAD");
    pushFromElsewhere(ctx, "main");
    // Work appears in the checkout after the first clean check, during the fetch.
    const spawnSync = (cmd, args, opts) => {
      const r = spawnSyncReal(cmd, args, opts);
      if (args[0] === "fetch") writeFileSync(path.join(ctx.repo, "wip.txt"), "work in progress\n");
      return r;
    };
    await assert.rejects(launchLocal(ctx.repo, "main", undefined, { spawnSync }), (e) => e.code === "worktree-dirty");
    assert.equal(git(ctx.repo, "rev-parse", "HEAD"), before);
    assert.equal(readFileSync(path.join(ctx.repo, "wip.txt"), "utf8"), "work in progress\n");
  });

  it("keeps a branch with unpushed commits that has diverged from origin, and says so", async () => {
    const ctx = setupRepo();
    git(ctx.repo, "switch", "-q", "-c", "feature/x");
    git(ctx.repo, "push", "-q", "-u", "origin", "feature/x");
    writeFileSync(path.join(ctx.repo, "mine.txt"), "mine\n");
    git(ctx.repo, "add", ".");
    git(ctx.repo, "commit", "-qm", "local work");
    const mine = git(ctx.repo, "rev-parse", "HEAD");
    git(ctx.repo, "switch", "-q", "main");
    pushFromElsewhere(ctx, "feature/x");

    const out = await launchLocal(ctx.repo, "feature/x");
    assert.equal(git(ctx.repo, "rev-parse", "HEAD"), mine);
    assert.equal(out.fastForwarded, false);
    assert.equal(out.baseIgnored, true);
  });

  it("tracks a branch that exists only on origin, and makes a new one from --base with no upstream", async () => {
    const ctx = setupRepo();
    git(ctx.repo, "switch", "-q", "-c", "feature/pr-42");
    writeFileSync(path.join(ctx.repo, "pr.txt"), "pr\n");
    git(ctx.repo, "add", ".");
    git(ctx.repo, "commit", "-qm", "pr");
    const pr = git(ctx.repo, "rev-parse", "HEAD");
    git(ctx.repo, "push", "-q", "origin", "feature/pr-42");
    git(ctx.repo, "switch", "-q", "main");
    git(ctx.repo, "branch", "-q", "-D", "feature/pr-42");

    await launchLocal(ctx.repo, "feature/pr-42");
    assert.equal(git(ctx.repo, "rev-parse", "HEAD"), pr);
    assert.equal(git(ctx.repo, "rev-parse", "--abbrev-ref", "feature/pr-42@{upstream}"), "origin/feature/pr-42");

    const out = await launchLocal(ctx.repo, "feature/on-pr", "origin/feature/pr-42");
    assert.equal(out.base, "origin/feature/pr-42");
    assert.equal(git(ctx.repo, "rev-parse", "HEAD"), pr);
    assert.throws(() => git(ctx.repo, "rev-parse", "--abbrev-ref", "feature/on-pr@{upstream}"));
  });
});

