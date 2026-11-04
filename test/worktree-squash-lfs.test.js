import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { assertSafeToReuseWithDefault, explainBotWorktrees, planBotWorktree } from "../lib/worktree/plan.js";
import { detectSquashMerge, executeWorktreePlan, findMergedPullRequestAtHead, isSquashMergedInto, isUpstreamGone } from "../lib/worktree/git-runner.js";
import { readWorktreeOptions, setWorktreeSkipLfs, skipLfsByPath } from "../lib/state/worktree-options.js";
import { runWorktreeCommand } from "../lib/worktree/command.js";
import { consumeWorktreeClaim } from "../lib/state/worktree-claims.js";

/** Paths compared as git reports them (macOS temp dirs sit under the /var -> /private/var symlink). */
const real = (p) => realpathSync.native(p);

const win = { caseInsensitive: true };
const WT1 = "C:\\dev\\myrepo-wt-grok-1";
const WT2 = "C:\\dev\\myrepo-wt-grok-2";

function planInput(overrides = {}) {
  return {
    repoPath: "C:\\dev\\myrepo",
    worktreeTag: "grok",
    branch: "feature/next",
    worktreeLines: [
      { path: WT1, branch: "refs/heads/feature/one" },
      { path: WT2, branch: "refs/heads/feature/two" },
    ],
    porcelain: { [WT1]: "", [WT2]: "" },
    mergedBranches: { [WT1]: [], [WT2]: [] },
    branchAncestorMerged: { [WT1]: false, [WT2]: false },
    unpushedLog: { [WT1]: "abc squash me\n", [WT2]: "def squash me\n" },
    defaultBranch: "main",
    busyPaths: new Set(),
    pathOptions: win,
    ...overrides,
  };
}

describe("worktree reuse after a squash merge", () => {
  it("does not reuse a branch whose commits are not in main and was not squash-merged", () => {
    const plan = planBotWorktree(planInput());
    assert.equal(plan.action, "create");
    assert.match(plan.path, /myrepo-wt-grok-3$/);
  });

  it("reuses a worktree whose PR merged at its HEAD", () => {
    const squash = { via: "pull-request", pr: { number: 10, url: "u" } };
    const plan = planBotWorktree(planInput({ squashMerged: { [WT1]: squash } }));
    assert.equal(plan.action, "reuse");
    assert.equal(plan.path, WT1);
    assert.deepEqual(plan.squashMerged, squash);
    assert.deepEqual(plan.steps[0].args, ["--no-track", "-c", "feature/next", "origin/main"]);
    const explained = explainBotWorktrees(planInput({ squashMerged: { [WT2]: { via: "upstream-deleted" } } }));
    assert.equal(explained[0].reusable, false);
    assert.match(explained[0].reason, /not merged/);
    assert.equal(explained[1].reusable, true);
    assert.match(explained[1].reason, /upstream deleted after merge/);
  });

  it("still refuses a squash-merged worktree with uncommitted changes or a busy thread", () => {
    const squashMerged = { [WT1]: { via: "upstream-deleted" } };
    const dirty = planBotWorktree(planInput({ squashMerged, porcelain: { [WT1]: " M a.js\n", [WT2]: "" } }));
    assert.equal(dirty.action, "create");
    const busy = planBotWorktree(planInput({ squashMerged, busyPaths: new Set([WT1]) }));
    assert.equal(busy.action, "create");
    assert.throws(
      () => assertSafeToReuseWithDefault({ wtPath: WT1, porcelain: " M a.js", unpushedLog: "x", branch: "feature/one", defaultBranch: "main", squashMerged: squashMerged[WT1] }),
      /uncommitted/,
    );
    assertSafeToReuseWithDefault({ wtPath: WT1, porcelain: "", unpushedLog: "x", branch: "feature/one", defaultBranch: "main", squashMerged: squashMerged[WT1] });
  });
});

describe("skip LFS", () => {
  const merged = { branchAncestorMerged: { [WT1]: true, [WT2]: true }, unpushedLog: { [WT1]: "", [WT2]: "" } };

  it("a normal request never reuses a skip-LFS worktree", () => {
    const plan = planBotWorktree(planInput({ ...merged, skipLfsByPath: { [WT1]: true } }));
    assert.equal(plan.path, WT2);
    assert.equal(plan.skipLfs, false);
    const none = planBotWorktree(planInput({ ...merged, skipLfsByPath: { [WT1]: true, [WT2]: true } }));
    assert.equal(none.action, "create");
  });

  it("a skip-LFS request prefers skip-LFS worktrees, and stays skip-LFS on reuse", () => {
    const plan = planBotWorktree(planInput({ ...merged, skipLfs: true, skipLfsByPath: { [WT2]: true } }));
    assert.equal(plan.path, WT2);
    assert.equal(plan.skipLfs, true);
    const fallback = planBotWorktree(planInput({ ...merged, skipLfs: true, skipLfsByPath: {} }));
    assert.equal(fallback.path, WT1);
    assert.equal(fallback.skipLfs, true);
  });

  it("runs git worktree add and switch with GIT_LFS_SKIP_SMUDGE=1", () => {
    const calls = [];
    const spawnSync = (cmd, args, opts) => {
      calls.push({ args, env: opts.env });
      // The fast-forward first checks the worktree is still on the planned branch.
      return { status: 0, stdout: args[0] === "symbolic-ref" ? "feature/next\n" : "", stderr: "" };
    };
    executeWorktreePlan(planBotWorktree(planInput({ ...merged, skipLfs: true })), { spawnSync });
    const sw = calls.find((c) => c.args[0] === "switch");
    assert.equal(sw.env.GIT_LFS_SKIP_SMUDGE, "1");
    assert.equal(calls.find((c) => c.args[0] === "branch").env, undefined);

    calls.length = 0;
    executeWorktreePlan(planBotWorktree(planInput({ skipLfs: true, worktreeLines: [] })), { spawnSync });
    const add = calls.find((c) => c.args[0] === "worktree");
    assert.equal(add.env.GIT_LFS_SKIP_SMUDGE, "1");

    calls.length = 0;
    executeWorktreePlan(planBotWorktree(planInput({ worktreeLines: [] })), { spawnSync });
    assert.equal(calls.find((c) => c.args[0] === "worktree").env, undefined);

    // The fast-forward of an existing branch that is behind checks files out too.
    calls.length = 0;
    const behind = {
      branch: "feature/next",
      target: "origin/main",
      targetSha: "c1",
      explicitBase: false,
      localSha: "c0",
      remoteRef: null,
      remoteSha: null,
      relation: "behind",
      checkedOutAt: null,
    };
    executeWorktreePlan(planBotWorktree(planInput({ ...merged, skipLfs: true, branchTarget: behind })), { spawnSync });
    assert.deepEqual(calls.find((c) => c.args[0] === "merge").args, ["merge", "--ff-only", "c1"]);
    assert.equal(calls.find((c) => c.args[0] === "merge").env.GIT_LFS_SKIP_SMUDGE, "1");
  });

  it("remembers skip-LFS per worktree path", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-wtopt-"));
    const deps = { worktreeOptionsFile: path.join(dir, "grok.worktrees.json") };
    setWorktreeSkipLfs("grok", "C:/dev/myrepo-wt-grok-1", true, deps);
    assert.deepEqual(Object.keys(skipLfsByPath("grok", deps)), [process.platform === "win32" ? WT1 : "C:/dev/myrepo-wt-grok-1"]);
    setWorktreeSkipLfs("grok", WT1, false, deps);
    assert.deepEqual(readWorktreeOptions("grok", deps), {});
  });
});

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** origin (bare) + clone with a feature branch that gets squash-merged into main on origin. */
function squashRepo() {
  const root = mkdtempSync(path.join(tmpdir(), "gd-squash-"));
  const origin = path.join(root, "origin.git");
  const work = path.join(root, "work");
  git(root, "init", "--bare", "-b", "main", origin);
  git(root, "clone", "-q", origin, work);
  for (const [k, v] of [["user.name", "t"], ["user.email", "t@t"], ["commit.gpgsign", "false"]]) git(work, "config", k, v);
  writeFileSync(path.join(work, "a.txt"), "one\n");
  git(work, "add", ".");
  git(work, "commit", "-qm", "base");
  git(work, "push", "-q", "origin", "main");
  git(work, "switch", "-qc", "feature/x");
  writeFileSync(path.join(work, "b.txt"), "feature\n");
  git(work, "add", ".");
  git(work, "commit", "-qm", "f1");
  writeFileSync(path.join(work, "a.txt"), "one\ntwo\n");
  git(work, "commit", "-qam", "f2");
  git(work, "push", "-qu", "origin", "feature/x");
  // Squash-merge on main elsewhere, then delete the remote branch.
  git(work, "switch", "-q", "main");
  git(work, "merge", "-q", "--squash", "feature/x");
  git(work, "commit", "-qm", "Squashed feature (#1)");
  git(work, "push", "-q", "origin", "main");
  git(work, "push", "-q", "origin", "--delete", "feature/x");
  git(work, "fetch", "-q", "--prune");
  git(work, "switch", "-q", "feature/x");
  return { work };
}

function hasGitLfs() {
  try {
    execFileSync("git", ["lfs", "version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** Run fn with HOME/USERPROFILE pointing at a fresh temp dir (bot files land there). */
async function withTempHome(fn) {
  const home = mkdtempSync(path.join(tmpdir(), "gd-home-"));
  const prev = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    return await fn(home);
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe("skip LFS with real git-lfs", { skip: !hasGitLfs() && "git-lfs not installed" }, () => {
  it("--skip-lfs leaves pointer files, a normal worktree gets the content, and reuse stays skip-LFS", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "gd-lfs-"));
    const origin = path.join(root, "origin.git");
    const work = path.join(root, "repo");
    git(root, "init", "--bare", "-q", "-b", "main", origin);
    git(root, "clone", "-q", origin, work);
    for (const [k, v] of [["user.name", "t"], ["user.email", "t@t"], ["commit.gpgsign", "false"]]) git(work, "config", k, v);
    git(work, "lfs", "install", "--local");
    git(work, "lfs", "track", "*.bin");
    writeFileSync(path.join(work, "big.bin"), "REAL-LFS-CONTENT\n");
    git(work, "add", ".");
    git(work, "commit", "-qm", "lfs file");
    git(work, "push", "-q", "origin", "main");
    git(work, "remote", "set-head", "origin", "main");
    const isPointer = (dir) => readFileSync(path.join(dir, "big.bin"), "utf8").startsWith("version https://git-lfs");

    await withTempHome(async () => {
      const skip = await runWorktreeCommand({ botId: "lfs", worktreeTag: "lfs", repoPath: work, branch: "a", skipLfs: true }, {});
      assert.equal(skip.action, "create");
      assert.equal(skip.skipLfs, true);
      assert.equal(isPointer(skip.path), true);

      const normal = await runWorktreeCommand({ botId: "lfs", worktreeTag: "lfs", repoPath: work, branch: "b" }, {});
      assert.notEqual(real(normal.path), real(skip.path));
      assert.equal(isPointer(normal.path), false);

      // Release the claims, then a skip-LFS request reuses the skip-LFS worktree.
      for (const p of [skip.path, normal.path]) consumeWorktreeClaim("lfs", p);
      const again = await runWorktreeCommand({ botId: "lfs", worktreeTag: "lfs", repoPath: work, branch: "c", skipLfs: true }, {});
      assert.equal(again.action, "reuse");
      assert.equal(real(again.path), real(skip.path));
      assert.equal(isPointer(again.path), true);
      consumeWorktreeClaim("lfs", again.path);
      // A normal request never takes the skip-LFS one.
      const normal2 = await runWorktreeCommand({ botId: "lfs", worktreeTag: "lfs", repoPath: work, branch: "d" }, {});
      assert.equal(real(normal2.path), real(normal.path));
      assert.equal(isPointer(normal2.path), false);
    });
  });
});

describe("squash-merge detection (real git)", () => {
  it("upstream deleted and change already in main counts as merged", () => {
    const { work } = squashRepo();
    assert.equal(isUpstreamGone("feature/x", work), true);
    assert.equal(isSquashMergedInto("feature/x", "origin/main", work), true);
    const noGh = { findMergedPullRequest: () => null };
    assert.deepEqual(detectSquashMerge("feature/x", "origin/main", work, noGh), { via: "upstream-deleted" });
  });

  it("a commit added after the merge is not merged", () => {
    const { work } = squashRepo();
    writeFileSync(path.join(work, "c.txt"), "later\n");
    git(work, "add", ".");
    git(work, "commit", "-qm", "after merge");
    assert.equal(isSquashMergedInto("feature/x", "origin/main", work), false);
    assert.equal(detectSquashMerge("feature/x", "origin/main", work, { findMergedPullRequest: () => null }), null);
  });

  it("a whitespace-only commit after the merge is not merged", () => {
    const { work } = squashRepo();
    writeFileSync(path.join(work, "b.txt"), "feature \n");
    git(work, "commit", "-qam", "trailing space after merge");
    assert.equal(isSquashMergedInto("feature/x", "origin/main", work), false);
    assert.equal(detectSquashMerge("feature/x", "origin/main", work, { findMergedPullRequest: () => null }), null);
  });

  it("a merged PR at the exact HEAD counts as merged", () => {
    const { work } = squashRepo();
    const head = git(work, "rev-parse", "HEAD");
    const seen = [];
    const deps = {
      findMergedPullRequest: (branch, sha) => {
        seen.push([branch, sha]);
        return sha === head ? { number: 7, url: "u" } : null;
      },
    };
    assert.deepEqual(detectSquashMerge("refs/heads/feature/x", "origin/main", work, deps), {
      via: "pull-request",
      pr: { number: 7, url: "u" },
    });
    assert.deepEqual(seen[0], ["feature/x", head]);
  });

  it("a merged PR whose head is ahead of the local HEAD counts as merged; one without the local HEAD does not", () => {
    const { work } = squashRepo();
    const head = git(work, "rev-parse", "HEAD");
    // The PR got one more commit pushed from somewhere else before it merged.
    git(work, "switch", "-q", "--detach");
    writeFileSync(path.join(work, "d.txt"), "pushed from elsewhere\n");
    git(work, "add", ".");
    git(work, "commit", "-qm", "pushed from elsewhere");
    const prHead = git(work, "rev-parse", "HEAD");
    git(work, "switch", "-q", "feature/x");
    const withPrs = (prs) => ({ listMergedPullRequests: () => prs });
    assert.deepEqual(
      detectSquashMerge("feature/x", "origin/main", work, withPrs([{ number: 8, headRefOid: prHead, url: "u" }])),
      { via: "pull-request", pr: { number: 8, url: "u" } },
    );
    assert.notEqual(head, prHead);

    // A local commit the PR never had: not merged.
    writeFileSync(path.join(work, "e.txt"), "local only\n");
    git(work, "add", ".");
    git(work, "commit", "-qm", "local only");
    assert.equal(
      findMergedPullRequestAtHead("feature/x", git(work, "rev-parse", "HEAD"), work, withPrs([{ number: 8, headRefOid: prHead, url: "u" }])),
      null,
    );
  });

  it("the worktree command reuses a squash-merged bot worktree (not only --explain)", async () => {
    const { work } = squashRepo();
    git(work, "remote", "set-head", "origin", "main");
    git(work, "switch", "-q", "main");
    const wt = path.join(path.dirname(work), "work-wt-grok-1");
    git(work, "worktree", "add", "-q", wt, "feature/x");
    const home = mkdtempSync(path.join(tmpdir(), "gd-home-"));
    const prev = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    try {
      const out = await runWorktreeCommand(
        { botId: "grok", worktreeTag: "grok", repoPath: work, branch: "feature/next" },
        { findMergedPullRequest: () => null },
      );
      assert.equal(out.action, "reuse");
      assert.equal(real(out.path), real(wt));
      assert.deepEqual(out.reusedSquashMerged, { via: "upstream-deleted" });
      assert.equal(git(wt, "branch", "--show-current"), "feature/next");
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("an upstream that still exists is not treated as deleted", () => {
    const { work } = squashRepo();
    git(work, "push", "-qu", "origin", "feature/x");
    assert.equal(isUpstreamGone("feature/x", work), false);
    assert.equal(detectSquashMerge("feature/x", "origin/main", work, { findMergedPullRequest: () => null }), null);
  });
});
