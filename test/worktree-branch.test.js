// A requested branch that already exists, against real temporary repos: it is never deleted or rebuilt.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runWorktreeCommand } from "../lib/worktree/command.js";
import { executeWorktreePlan } from "../lib/worktree/git-runner.js";
import { withHome } from "./cli-env.js";

const BOT = "CoreBot";

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** origin (bare) and a clone `game` with one commit on main; HOME is a fresh dir under the same root. */
function setupRepo() {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "gd-wtbranch-")));
  const origin = path.join(root, "origin.git");
  const repo = path.join(root, "game");
  git(root, "init", "--bare", "-q", "-b", "main", origin);
  git(root, "clone", "-q", origin, repo);
  for (const [k, v] of [["user.name", "t"], ["user.email", "t@example.com"], ["commit.gpgsign", "false"]]) git(repo, "config", k, v);
  writeFileSync(path.join(repo, "a.txt"), "a\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "init");
  git(repo, "push", "-q", "origin", "main");
  git(repo, "remote", "set-head", "origin", "main");
  const home = path.join(root, "home");
  mkdirSync(home);
  return { root, repo, home, wt1: path.join(root, `game-wt-${BOT}-1`) };
}

/** A branch `name` off main with one commit of its own; the clone stays on main. */
function commitOnBranch(repo, name) {
  git(repo, "switch", "-q", "-c", name);
  writeFileSync(path.join(repo, `${name.replace(/\W/g, "_")}.txt`), "work\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", `work on ${name}`);
  git(repo, "switch", "-q", "main");
  return git(repo, "rev-parse", name);
}

function prepare(ctx, branch) {
  return withHome(ctx.home, () => runWorktreeCommand({ botName: BOT, repoPath: ctx.repo, branch }).catch((e) => e));
}

const branchSha = (repo, name) => {
  try {
    return git(repo, "rev-parse", "--verify", "--quiet", `refs/heads/${name}`);
  } catch {
    return null;
  }
};

describe("worktree --branch for a branch that already exists (real git)", () => {
  it("keeps a pushed, unmerged branch and refuses with a hint instead of deleting it", async () => {
    const ctx = setupRepo();
    const sha = commitOnBranch(ctx.repo, "feat/work");
    git(ctx.repo, "push", "-q", "-u", "origin", "feat/work");

    const err = await prepare(ctx, "feat/work");
    assert.ok(err instanceof Error);
    assert.equal(err.code, "worktree-branch-exists");
    assert.match(err.hint, /--worktree --worktree-path <path> --branch feat\/work/);
    assert.equal(branchSha(ctx.repo, "feat/work"), sha);
    assert.equal(existsSync(ctx.wt1), false);
  });

  it("keeps a local branch that was never pushed", async () => {
    const ctx = setupRepo();
    const sha = commitOnBranch(ctx.repo, "feat/local");

    const err = await prepare(ctx, "feat/local");
    assert.equal(err.code, "worktree-branch-exists");
    assert.equal(branchSha(ctx.repo, "feat/local"), sha);
  });

  it("does not rebuild a branch that exists only on origin from main", async () => {
    const ctx = setupRepo();
    commitOnBranch(ctx.repo, "feature/pr-42");
    git(ctx.repo, "push", "-q", "origin", "feature/pr-42");
    git(ctx.repo, "branch", "-q", "-D", "feature/pr-42");

    const err = await prepare(ctx, "feature/pr-42");
    assert.equal(err.code, "worktree-branch-exists");
    assert.match(err.hint, /origin\/feature\/pr-42/);
    assert.equal(branchSha(ctx.repo, "feature/pr-42"), null);
    assert.equal(existsSync(ctx.wt1), false);
  });

  it("treats refs/heads/<branch> as the same branch", async () => {
    const ctx = setupRepo();
    commitOnBranch(ctx.repo, "feature/work");
    git(ctx.repo, "push", "-q", "origin", "feature/work");
    git(ctx.repo, "branch", "-q", "-D", "feature/work");

    const err = await prepare(ctx, "refs/heads/feature/work");
    assert.equal(err.code, "worktree-branch-exists");
    assert.equal(branchSha(ctx.repo, "feature/work"), null);
  });

  it("strips refs/heads/ once: a doubly prefixed --branch is checked under the name it was probed with", async () => {
    const ctx = setupRepo();
    // refs/heads/refs/heads/feature/work, merged (at main); and feature/work with unmerged work.
    git(ctx.repo, "branch", "refs/heads/feature/work");
    const sha = commitOnBranch(ctx.repo, "feature/work");

    const out = await prepare(ctx, "refs/heads/refs/heads/feature/work");
    assert.equal(out.ok, true, out.message);
    assert.equal(git(out.path, "symbolic-ref", "HEAD"), "refs/heads/refs/heads/feature/work");
    assert.equal(branchSha(ctx.repo, "feature/work"), sha);
  });

  it("checks out an existing local branch at main as it is, without -b", async () => {
    const ctx = setupRepo();
    git(ctx.repo, "branch", "fix/old");

    const out = await prepare(ctx, "fix/old");
    assert.equal(out.ok, true, out.message);
    assert.equal(out.action, "create");
    assert.equal(git(out.path, "branch", "--show-current"), "fix/old");
  });

  it("creates a branch that exists nowhere from main", async () => {
    const ctx = setupRepo();
    const out = await prepare(ctx, "feature/new");
    assert.equal(out.ok, true, out.message);
    assert.equal(git(out.path, "rev-parse", "HEAD"), git(ctx.repo, "rev-parse", "origin/main"));
  });
});

describe("executeWorktreePlan cleanup after a failed worktree add (real git)", () => {
  it("does not delete an existing pushed branch that a stale plan asked to create with -b", () => {
    const ctx = setupRepo();
    const sha = commitOnBranch(ctx.repo, "feat/work");
    git(ctx.repo, "push", "-q", "-u", "origin", "feat/work");
    // The plan older versions made for this branch: `worktree add -b` that is bound to fail.
    const plan = {
      steps: [
        {
          cmd: "worktree",
          args: ["add", ctx.wt1, "-b", "feat/work", "origin/main"],
          cwd: ctx.repo,
          createdBranch: "feat/work",
        },
      ],
    };
    assert.throws(
      () => executeWorktreePlan(plan),
      (e) => /already exists/.test(e.message) && !/Removed branch|Could not remove/.test(e.message),
    );
    assert.equal(branchSha(ctx.repo, "feat/work"), sha);
  });
});
