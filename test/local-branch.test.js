import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync as spawnSyncReal } from "node:child_process";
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
import { normalizePathNative } from "../lib/fs-paths.js";
import { gitIn } from "./repo-helpers.js";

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

/** origin (bare) and a clone `myapp` on main with one commit. */
function setupRepo() {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "gd-local-")));
  const origin = path.join(root, "origin.git");
  const repo = path.join(root, "myapp");
  gitIn(root, "init", "--bare", "-q", "-b", "main", origin);
  gitIn(root, "clone", "-q", origin, repo);
  for (const [k, v] of [["user.name", "t"], ["user.email", "t@example.com"], ["commit.gpgsign", "false"]]) gitIn(repo, "config", k, v);
  writeFileSync(path.join(repo, "a.txt"), "a\n");
  gitIn(repo, "add", ".");
  gitIn(repo, "commit", "-qm", "init");
  gitIn(repo, "push", "-q", "origin", "main");
  gitIn(repo, "remote", "set-head", "origin", "main");
  return { root, repo };
}

/** A commit on `branch` made in a second clone and pushed, so the first clone's copy falls behind. */
function pushFromElsewhere(ctx, branch) {
  const other = path.join(ctx.root, `other-${Math.random().toString(16).slice(2)}`);
  gitIn(ctx.root, "clone", "-q", "-b", branch, path.join(ctx.root, "origin.git"), other);
  for (const [k, v] of [["user.name", "t"], ["user.email", "t@example.com"], ["commit.gpgsign", "false"]]) gitIn(other, "config", k, v);
  writeFileSync(path.join(other, "pushed.txt"), "from elsewhere\n");
  gitIn(other, "add", ".");
  gitIn(other, "commit", "-qm", "pushed from elsewhere");
  gitIn(other, "push", "-q", "origin", branch);
  return gitIn(other, "rev-parse", "HEAD");
}

const launchLocal = (repo, branchName, base, deps) =>
  prepareLocalBranchForLaunch({ repoPath: repo, branchName, base, token: null, projectId: null }, deps);

describe("launch --local --branch (real git)", () => {
  it("fast-forwards an existing local branch that is behind origin/<branch>", async () => {
    const ctx = setupRepo();
    gitIn(ctx.repo, "switch", "-q", "-c", "feature/x");
    gitIn(ctx.repo, "push", "-q", "-u", "origin", "feature/x");
    gitIn(ctx.repo, "switch", "-q", "main");
    const pushed = pushFromElsewhere(ctx, "feature/x");

    const out = await launchLocal(ctx.repo, "feature/x");
    assert.equal(gitIn(ctx.repo, "branch", "--show-current"), "feature/x");
    assert.equal(gitIn(ctx.repo, "rev-parse", "HEAD"), pushed);
    assert.equal(out.fastForwarded, true);
    assert.equal(out.base, "origin/feature/x");
    assert.equal(out.headSha, pushed);
  });

  it("fast-forwards the branch the checkout is already on", async () => {
    const ctx = setupRepo();
    const pushed = pushFromElsewhere(ctx, "main");
    const out = await launchLocal(ctx.repo, "main");
    assert.equal(out.fastForwarded, true);
    assert.equal(gitIn(ctx.repo, "rev-parse", "HEAD"), pushed);
  });

  it("does not fast-forward a checkout that got changes while it was being fetched", async () => {
    const ctx = setupRepo();
    const before = gitIn(ctx.repo, "rev-parse", "HEAD");
    pushFromElsewhere(ctx, "main");
    // Work appears in the checkout after the first clean check, during the fetch.
    const spawnSync = (cmd, args, opts) => {
      const r = spawnSyncReal(cmd, args, opts);
      if (args[0] === "fetch") writeFileSync(path.join(ctx.repo, "wip.txt"), "work in progress\n");
      return r;
    };
    await assert.rejects(launchLocal(ctx.repo, "main", undefined, { spawnSync }), (e) => e.code === "worktree-dirty");
    assert.equal(gitIn(ctx.repo, "rev-parse", "HEAD"), before);
    assert.equal(readFileSync(path.join(ctx.repo, "wip.txt"), "utf8"), "work in progress\n");
  });

  it("keeps a branch with unpushed commits that has diverged from origin, and says so", async () => {
    const ctx = setupRepo();
    gitIn(ctx.repo, "switch", "-q", "-c", "feature/x");
    gitIn(ctx.repo, "push", "-q", "-u", "origin", "feature/x");
    writeFileSync(path.join(ctx.repo, "mine.txt"), "mine\n");
    gitIn(ctx.repo, "add", ".");
    gitIn(ctx.repo, "commit", "-qm", "local work");
    const mine = gitIn(ctx.repo, "rev-parse", "HEAD");
    gitIn(ctx.repo, "switch", "-q", "main");
    pushFromElsewhere(ctx, "feature/x");

    const out = await launchLocal(ctx.repo, "feature/x");
    assert.equal(gitIn(ctx.repo, "rev-parse", "HEAD"), mine);
    assert.equal(out.fastForwarded, false);
    assert.equal(out.baseIgnored, true);
  });

  it("tracks a branch that exists only on origin, and makes a new one from --base with no upstream", async () => {
    const ctx = setupRepo();
    gitIn(ctx.repo, "switch", "-q", "-c", "feature/pr-42");
    writeFileSync(path.join(ctx.repo, "pr.txt"), "pr\n");
    gitIn(ctx.repo, "add", ".");
    gitIn(ctx.repo, "commit", "-qm", "pr");
    const pr = gitIn(ctx.repo, "rev-parse", "HEAD");
    gitIn(ctx.repo, "push", "-q", "origin", "feature/pr-42");
    gitIn(ctx.repo, "switch", "-q", "main");
    gitIn(ctx.repo, "branch", "-q", "-D", "feature/pr-42");

    await launchLocal(ctx.repo, "feature/pr-42");
    assert.equal(gitIn(ctx.repo, "rev-parse", "HEAD"), pr);
    assert.equal(gitIn(ctx.repo, "rev-parse", "--abbrev-ref", "feature/pr-42@{upstream}"), "origin/feature/pr-42");

    const out = await launchLocal(ctx.repo, "feature/on-pr", "origin/feature/pr-42");
    assert.equal(out.base, "origin/feature/pr-42");
    assert.equal(gitIn(ctx.repo, "rev-parse", "HEAD"), pr);
    assert.throws(() => gitIn(ctx.repo, "rev-parse", "--abbrev-ref", "feature/on-pr@{upstream}"));
  });
});


/** A repository with no remote at all (a local-only Unity-style project): `myapp` on main with one commit. */
function setupLocalOnlyRepo() {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "gd-local-only-")));
  const repo = path.join(root, "myapp");
  gitIn(root, "init", "-q", "-b", "main", repo);
  for (const [k, v] of [["user.name", "t"], ["user.email", "t@example.com"], ["commit.gpgsign", "false"]]) gitIn(repo, "config", k, v);
  writeFileSync(path.join(repo, "a.txt"), "a\n");
  gitIn(repo, "add", ".");
  gitIn(repo, "commit", "-qm", "init");
  return { root, repo };
}

/** spawnSync that runs git for real and records the args of each call. */
function recordingGit() {
  const calls = [];
  const spawnSync = (cmd, args, opts) => {
    calls.push(args);
    return spawnSyncReal(cmd, args, opts);
  };
  return { calls, spawnSync };
}

const commitHere = (repo, file) => {
  writeFileSync(path.join(repo, file), `${file}\n`);
  gitIn(repo, "add", ".");
  gitIn(repo, "commit", "-qm", `add ${file}`);
  return gitIn(repo, "rev-parse", "HEAD");
};

describe("launch --local --branch in a repository with no origin remote (real git)", () => {
  it("makes a new branch from the local HEAD without fetching, and says so", async () => {
    const ctx = setupLocalOnlyRepo();
    const head = gitIn(ctx.repo, "rev-parse", "HEAD");
    const { calls, spawnSync } = recordingGit();

    const out = await launchLocal(ctx.repo, "feature/x", undefined, { spawnSync });
    assert.equal(gitIn(ctx.repo, "branch", "--show-current"), "feature/x");
    assert.equal(gitIn(ctx.repo, "rev-parse", "HEAD"), head);
    assert.equal(out.branch, "feature/x");
    assert.equal(out.base, "HEAD");
    assert.equal(out.baseSha, head);
    assert.equal(out.headSha, head);
    assert.equal(out.fastForwarded, false);
    assert.equal(out.branchedLocally, true);
    assert.match(out.note, /no origin remote/);
    assert.equal(calls.some((a) => a[0] === "fetch"), false);
    assert.throws(() => gitIn(ctx.repo, "rev-parse", "--abbrev-ref", "feature/x@{upstream}"));
  });

  it("starts the branch at HEAD even when HEAD is on another branch, or detached", async () => {
    const ctx = setupLocalOnlyRepo();
    gitIn(ctx.repo, "switch", "-q", "-c", "feature/base");
    const onBase = commitHere(ctx.repo, "base.txt");
    const out = await launchLocal(ctx.repo, "feature/child");
    assert.equal(out.baseSha, onBase);
    assert.equal(gitIn(ctx.repo, "rev-parse", "feature/child"), onBase);

    gitIn(ctx.repo, "switch", "-q", "--detach", "main");
    const main = gitIn(ctx.repo, "rev-parse", "main");
    const detached = await launchLocal(ctx.repo, "feature/from-detached");
    assert.equal(detached.baseSha, main);
    assert.equal(gitIn(ctx.repo, "branch", "--show-current"), "feature/from-detached");
  });

  it("switches to an existing local branch as it is, never moving it", async () => {
    const ctx = setupLocalOnlyRepo();
    gitIn(ctx.repo, "switch", "-q", "-c", "feature/x");
    const mine = commitHere(ctx.repo, "mine.txt");
    gitIn(ctx.repo, "switch", "-q", "main");
    commitHere(ctx.repo, "later.txt");

    const out = await launchLocal(ctx.repo, "feature/x");
    assert.equal(gitIn(ctx.repo, "branch", "--show-current"), "feature/x");
    assert.equal(gitIn(ctx.repo, "rev-parse", "HEAD"), mine);
    assert.equal(out.fastForwarded, false);
    assert.equal(out.branchedLocally, true);

    // Already on it: nothing to do.
    const again = await launchLocal(ctx.repo, "feature/x");
    assert.equal(again.headSha, mine);
  });

  it("knows the branch it is on when a tag has the same name", async () => {
    const ctx = setupLocalOnlyRepo();
    gitIn(ctx.repo, "tag", "main");
    const head = gitIn(ctx.repo, "rev-parse", "HEAD");
    const out = await launchLocal(ctx.repo, "main");
    assert.equal(out.headSha, head);
    assert.equal(gitIn(ctx.repo, "branch", "--show-current"), "main");
  });

  it("starts a new branch at --base, a local branch or tag, and refuses one that names nothing", async () => {
    const ctx = setupLocalOnlyRepo();
    const first = gitIn(ctx.repo, "rev-parse", "HEAD");
    gitIn(ctx.repo, "tag", "v1");
    commitHere(ctx.repo, "later.txt");

    const out = await launchLocal(ctx.repo, "feature/from-tag", "v1");
    assert.equal(out.base, "v1");
    assert.equal(gitIn(ctx.repo, "rev-parse", "HEAD"), first);

    await assert.rejects(
      launchLocal(ctx.repo, "feature/nope", "origin/main"),
      (e) => e.code === "bad-base" && /no origin remote/.test(e.message) && !/git switch|failed in/.test(e.message) && Boolean(e.hint),
    );
    assert.equal(gitIn(ctx.repo, "branch", "--show-current"), "feature/from-tag");
  });

  it("still refuses a dirty tree first, and a branch checked out in another worktree", async () => {
    const ctx = setupLocalOnlyRepo();
    const other = path.join(ctx.root, "myapp-wt-1");
    gitIn(ctx.repo, "worktree", "add", "-q", "-b", "feature/held", other);
    await assert.rejects(launchLocal(ctx.repo, "feature/held"), (e) => e.code === "worktree-branch-checked-out");

    writeFileSync(path.join(ctx.repo, "wip.txt"), "wip\n");
    await assert.rejects(launchLocal(ctx.repo, "feature/x"), /uncommitted changes/);
    assert.equal(gitIn(ctx.repo, "branch", "--show-current"), "main");
  });

  it("refuses a repository with no commit yet with a clear result, not a git error", async () => {
    const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "gd-local-empty-")));
    gitIn(root, "init", "-q", "-b", "main");
    await assert.rejects(
      launchLocal(root, "feature/x"),
      (e) => e.code === "bad-base" && /no commit/.test(e.message) && !/failed in/.test(e.message) && Boolean(e.hint),
    );
  });

  it("leaves a repository that has an origin as it was: fetched, no branchedLocally", async () => {
    const ctx = setupRepo();
    const { calls, spawnSync } = recordingGit();
    const out = await launchLocal(ctx.repo, "feature/y", undefined, { spawnSync });
    assert.equal(calls.some((a) => a[0] === "fetch" && a[1] === "origin"), true);
    assert.equal(out.base, "origin/main");
    assert.equal(out.branchedLocally, undefined);
    assert.equal(out.note, undefined);
  });
});
