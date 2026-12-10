// The base/branch policy of `worktree --branch [--base]`, against real temporary repos: a branch is
// only ever fast-forwarded, in a clean tree, and is never deleted, reset or rebuilt.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runWorktreeCommand } from "../lib/worktree/prepare.js";
import { executeWorktreePlan, gatherWorktreeState, listMergedBranches } from "../lib/worktree/git-runner.js";
import { resolveBusyWorktreePaths } from "../lib/backend/t3/worktree-busy.js";
import { withHome } from "./cli-env.js";
import { gitIn } from "./repo-helpers.js";

const BOT = "CoreBot";

/** origin (bare) and a clone `game` with one commit on main; HOME is a fresh dir under the same root. */
function setupRepo() {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "gd-wtbranch-")));
  const origin = path.join(root, "origin.git");
  const repo = path.join(root, "game");
  gitIn(root, "init", "--bare", "-q", "-b", "main", origin);
  gitIn(root, "clone", "-q", origin, repo);
  for (const [k, v] of [["user.name", "t"], ["user.email", "t@example.com"], ["commit.gpgsign", "false"]]) gitIn(repo, "config", k, v);
  writeFileSync(path.join(repo, "a.txt"), "a\n");
  gitIn(repo, "add", ".");
  gitIn(repo, "commit", "-qm", "init");
  gitIn(repo, "push", "-q", "origin", "main");
  gitIn(repo, "remote", "set-head", "origin", "main");
  const home = path.join(root, "home");
  mkdirSync(home);
  return { root, repo, home, wt1: path.join(root, `game-wt-${BOT}-1`), wt2: path.join(root, `game-wt-${BOT}-2`) };
}

/** A branch `name` off `from` (default: what the clone has checked out) with one commit of its own; the clone stays on main. */
function commitOnBranch(repo, name, from = "main") {
  gitIn(repo, "switch", "-q", "-c", name, from);
  writeFileSync(path.join(repo, `${name.replace(/\W/g, "_")}.txt`), "work\n");
  gitIn(repo, "add", ".");
  gitIn(repo, "commit", "-qm", `work on ${name}`);
  gitIn(repo, "switch", "-q", "main");
  return gitIn(repo, "rev-parse", name);
}

/** A new commit on origin's main (made in the clone and pushed); returns its sha. */
function advanceMain(repo, file = "later.txt") {
  writeFileSync(path.join(repo, file), "later\n");
  gitIn(repo, "add", ".");
  gitIn(repo, "commit", "-qm", `add ${file}`);
  gitIn(repo, "push", "-q", "origin", "main");
  return gitIn(repo, "rev-parse", "HEAD");
}

/** The worktree command, with T3's thread list read as `shell` (none by default); `token: null` means T3 can't be asked. */
function prepare(ctx, branch, { base, explainOnly, ...deps } = {}) {
  return withHome(ctx.home, () =>
    runWorktreeCommand({ botId: BOT, worktreeTag: BOT, repoPath: ctx.repo, branch, base, explainOnly }, { token: "tok", shell: { threads: [] }, resolveBusy: resolveBusyWorktreePaths, ...deps }).catch((e) => e),
  );
}

/** spawnSync that runs git for real and records each call's args and cwd. */
function recordingSpawn() {
  const calls = [];
  const spawnSync = (cmd, args, opts) => {
    calls.push({ args, cwd: opts?.cwd });
    return execFileSyncResult(cmd, args, opts);
  };
  return { calls, spawnSync };
}

const branchSha = (repo, name) => {
  try {
    return gitIn(repo, "rev-parse", "--verify", "--quiet", `refs/heads/${name}`);
  } catch {
    return null;
  }
};

const upstreamOf = (cwd, name) => {
  try {
    return gitIn(cwd, "rev-parse", "--abbrev-ref", `${name}@{upstream}`);
  } catch {
    return null;
  }
};

describe("worktree --branch for a branch that already exists (real git)", () => {
  it("checks out a pushed, unmerged branch as it is instead of deleting or rebuilding it", async () => {
    const ctx = setupRepo();
    const sha = commitOnBranch(ctx.repo, "feat/work");
    gitIn(ctx.repo, "push", "-q", "-u", "origin", "feat/work");

    const out = await prepare(ctx, "feat/work");
    assert.equal(out.ok, true, out.message);
    assert.equal(out.action, "create");
    assert.equal(out.reused, false);
    assert.equal(gitIn(out.path, "rev-parse", "HEAD"), sha);
    assert.equal(out.headSha, sha);
    assert.equal(out.base, "origin/feat/work");
    assert.equal(out.baseSha, sha);
    assert.equal(out.fastForwarded, false);
    assert.equal(out.baseIgnored, undefined);
    assert.equal(upstreamOf(out.path, "feat/work"), "origin/feat/work");
  });

  it("checks out a local branch that was never pushed as it is", async () => {
    const ctx = setupRepo();
    const sha = commitOnBranch(ctx.repo, "feat/local");

    const out = await prepare(ctx, "feat/local");
    assert.equal(out.ok, true, out.message);
    assert.equal(branchSha(ctx.repo, "feat/local"), sha);
    assert.equal(gitIn(out.path, "rev-parse", "HEAD"), sha);
    assert.equal(out.baseIgnored, undefined);
  });

  it("keeps a local branch that has diverged from main as it is, and says the base was ignored", async () => {
    const ctx = setupRepo();
    const sha = commitOnBranch(ctx.repo, "feat/old-work");
    advanceMain(ctx.repo);

    const out = await prepare(ctx, "feat/old-work");
    assert.equal(out.ok, true, out.message);
    assert.equal(gitIn(out.path, "rev-parse", "HEAD"), sha);
    assert.equal(out.baseIgnored, true);
    assert.match(out.baseIgnoredReason, /origin\/main/);
  });

  it("makes a branch that exists only on origin track it, with the PR's content", async () => {
    const ctx = setupRepo();
    const sha = commitOnBranch(ctx.repo, "feature/pr-42");
    gitIn(ctx.repo, "push", "-q", "origin", "feature/pr-42");
    gitIn(ctx.repo, "branch", "-q", "-D", "feature/pr-42");

    const out = await prepare(ctx, "feature/pr-42");
    assert.equal(out.ok, true, out.message);
    assert.equal(gitIn(out.path, "rev-parse", "HEAD"), sha);
    assert.equal(upstreamOf(out.path, "feature/pr-42"), "origin/feature/pr-42");
    assert.equal(out.base, "origin/feature/pr-42");
  });

  it("reuses a free worktree for a branch that exists only on origin, tracking it", async () => {
    const ctx = setupRepo();
    gitIn(ctx.repo, "worktree", "add", "-q", "-b", "feature/done", ctx.wt1, "origin/main");
    const sha = commitOnBranch(ctx.repo, "feature/pr-42");
    gitIn(ctx.repo, "push", "-q", "origin", "feature/pr-42");
    gitIn(ctx.repo, "branch", "-q", "-D", "feature/pr-42");

    const out = await prepare(ctx, "feature/pr-42");
    assert.equal(out.ok, true, out.message);
    assert.equal(out.action, "reuse");
    assert.equal(out.reused, true);
    assert.equal(out.path, ctx.wt1);
    assert.equal(gitIn(ctx.wt1, "rev-parse", "HEAD"), sha);
    assert.equal(upstreamOf(ctx.wt1, "feature/pr-42"), "origin/feature/pr-42");
  });

  it("treats refs/heads/<branch> as the same branch", async () => {
    const ctx = setupRepo();
    const sha = commitOnBranch(ctx.repo, "feature/work");
    gitIn(ctx.repo, "push", "-q", "origin", "feature/work");
    gitIn(ctx.repo, "branch", "-q", "-D", "feature/work");

    const out = await prepare(ctx, "refs/heads/feature/work");
    assert.equal(out.branch, "feature/work");
    assert.equal(gitIn(out.path, "rev-parse", "HEAD"), sha);
  });

  it("strips refs/heads/ once: a doubly prefixed --branch is checked under the name it was probed with", async () => {
    const ctx = setupRepo();
    // refs/heads/refs/heads/feature/work, merged (at main); and feature/work with unmerged work.
    gitIn(ctx.repo, "branch", "refs/heads/feature/work");
    const sha = commitOnBranch(ctx.repo, "feature/work");

    const out = await prepare(ctx, "refs/heads/refs/heads/feature/work");
    assert.equal(out.ok, true, out.message);
    assert.equal(gitIn(out.path, "symbolic-ref", "HEAD"), "refs/heads/refs/heads/feature/work");
    assert.equal(branchSha(ctx.repo, "feature/work"), sha);
  });

  it("checks out an existing local branch at main as it is, without -b", async () => {
    const ctx = setupRepo();
    gitIn(ctx.repo, "branch", "fix/old");

    const out = await prepare(ctx, "fix/old");
    assert.equal(out.ok, true, out.message);
    assert.equal(out.action, "create");
    assert.equal(gitIn(out.path, "branch", "--show-current"), "fix/old");
    assert.equal(out.fastForwarded, false);
  });

  it("fast-forwards a merged local branch that is behind main", async () => {
    const ctx = setupRepo();
    gitIn(ctx.repo, "branch", "fix/old");
    const main = advanceMain(ctx.repo);

    const out = await prepare(ctx, "fix/old");
    assert.equal(out.ok, true, out.message);
    assert.equal(out.fastForwarded, true);
    assert.equal(gitIn(out.path, "rev-parse", "HEAD"), main);
    assert.equal(branchSha(ctx.repo, "fix/old"), main);
  });

  it("creates a branch that exists nowhere from main, with no upstream", async () => {
    const ctx = setupRepo();
    const out = await prepare(ctx, "feature/new");
    assert.equal(out.ok, true, out.message);
    assert.equal(gitIn(out.path, "rev-parse", "HEAD"), gitIn(ctx.repo, "rev-parse", "origin/main"));
    assert.equal(out.base, "origin/main");
    assert.equal(upstreamOf(out.path, "feature/new"), null);
  });

  it("refuses a branch checked out in the user's own checkout", async () => {
    const ctx = setupRepo();
    gitIn(ctx.repo, "switch", "-q", "-c", "feature/mine");

    const err = await prepare(ctx, "feature/mine");
    assert.equal(err.code, "worktree-branch-checked-out");
    assert.equal(err.worktreePath, ctx.repo);
    assert.equal(existsSync(ctx.wt1), false);
  });
});

describe("worktree --base (real git)", () => {
  /** origin/release, one commit ahead of main. */
  function withRelease(ctx) {
    const sha = commitOnBranch(ctx.repo, "release");
    gitIn(ctx.repo, "push", "-q", "origin", "release");
    gitIn(ctx.repo, "branch", "-q", "-D", "release");
    return sha;
  }

  it("starts a new branch at the base, with no upstream", async () => {
    const ctx = setupRepo();
    const release = withRelease(ctx);

    const out = await prepare(ctx, "feature/on-release", { base: "origin/release" });
    assert.equal(out.ok, true, out.message);
    assert.equal(gitIn(out.path, "rev-parse", "HEAD"), release);
    assert.equal(out.base, "origin/release");
    assert.equal(out.baseSha, release);
    assert.equal(upstreamOf(out.path, "feature/on-release"), null);
  });

  it("also starts an unnamed bot branch at the base", async () => {
    const ctx = setupRepo();
    const release = withRelease(ctx);
    const out = await prepare(ctx, undefined, { base: "origin/release" });
    assert.equal(out.ok, true, out.message);
    assert.match(out.branch, /^feature\/bot-/);
    assert.equal(gitIn(out.path, "rev-parse", "HEAD"), release);
  });

  it("refuses a base that names no commit, before touching anything", async () => {
    const ctx = setupRepo();
    for (const base of ["origin/nope", "--upload-pack=x"]) {
      const err = await prepare(ctx, "feature/x", { base });
      assert.equal(err.code, "bad-base", base);
      assert.match(err.hint, /origin\/<branch>/);
    }
    assert.equal(branchSha(ctx.repo, "feature/x"), null);
    assert.equal(existsSync(ctx.wt1), false);
  });

  it("fast-forwards an existing branch that is behind the base", async () => {
    const ctx = setupRepo();
    gitIn(ctx.repo, "branch", "feature/x");
    const release = withRelease(ctx);

    const out = await prepare(ctx, "feature/x", { base: "origin/release" });
    assert.equal(out.ok, true, out.message);
    assert.equal(out.fastForwarded, true);
    assert.equal(gitIn(out.path, "rev-parse", "HEAD"), release);
  });

  it("refuses an existing branch that has diverged from the base, and changes nothing", async () => {
    const ctx = setupRepo();
    const sha = commitOnBranch(ctx.repo, "feature/x");
    withRelease(ctx);

    const err = await prepare(ctx, "feature/x", { base: "origin/release" });
    assert.equal(err.code, "worktree-not-fast-forward");
    assert.match(err.hint, /Leave out --base/);
    assert.equal(branchSha(ctx.repo, "feature/x"), sha);
    assert.equal(existsSync(ctx.wt1), false);
  });
});

describe("asking again for the branch of this bot's worktree (real git)", () => {
  async function prepared() {
    const ctx = setupRepo();
    const first = await prepare(ctx, "feature/x");
    assert.equal(first.action, "create", first.message);
    return ctx;
  }

  it("returns it as it is when nothing moved, uncommitted changes and all", async () => {
    const ctx = await prepared();
    writeFileSync(path.join(ctx.wt1, "a.txt"), "changed by checkout\n");
    const out = await prepare(ctx, "feature/x");
    assert.equal(out.action, "resume");
    assert.equal(out.reused, true);
    assert.equal(out.fastForwarded, false);
    assert.match(out.note, /as it is/);
    assert.equal(readFileSync(path.join(ctx.wt1, "a.txt"), "utf8"), "changed by checkout\n");
  });

  it("fast-forwards it when main moved on and the tree is clean", async () => {
    const ctx = await prepared();
    const main = advanceMain(ctx.repo);
    const out = await prepare(ctx, "feature/x");
    assert.equal(out.action, "resume");
    assert.equal(out.fastForwarded, true);
    assert.equal(out.headSha, main);
    assert.equal(gitIn(ctx.wt1, "rev-parse", "HEAD"), main);
  });

  it("refuses with worktree-dirty when main moved on and the tree has changes, and keeps them", async () => {
    const ctx = await prepared();
    const before = gitIn(ctx.wt1, "rev-parse", "HEAD");
    advanceMain(ctx.repo);
    writeFileSync(path.join(ctx.wt1, "a.txt"), "uncommitted work\n");
    const err = await prepare(ctx, "feature/x");
    assert.equal(err.code, "worktree-dirty");
    assert.equal(err.worktreePath, ctx.wt1);
    assert.equal(gitIn(ctx.wt1, "rev-parse", "HEAD"), before);
    assert.equal(readFileSync(path.join(ctx.wt1, "a.txt"), "utf8"), "uncommitted work\n");
  });

  it("resumes it after its 30-minute claim has expired", async () => {
    const ctx = await prepared();
    const out = await prepare(ctx, "feature/x", { nowMs: Date.now() + 31 * 60 * 1000 });
    assert.equal(out.action, "resume", out.message);
    assert.equal(out.path, ctx.wt1);
  });

  it("refuses with worktree-branch-busy while a thread that is not settled is on it, and resumes once it is", async () => {
    const ctx = await prepared();
    advanceMain(ctx.repo);
    const thread = { id: "th_1", worktreePath: ctx.wt1, status: "running", activeRunId: "r" };
    const { calls, spawnSync } = recordingSpawn();
    const err = await prepare(ctx, "feature/x", { token: "tok", shell: { threads: [thread] }, spawnSync });
    assert.equal(err.code, "worktree-branch-busy");
    assert.equal(err.worktreePath, ctx.wt1);
    // An agent may be working there: nothing ran inside it.
    assert.deepEqual(calls.filter((c) => c.cwd === ctx.wt1).map((c) => c.args.join(" ")), []);

    const settled = { ...thread, status: "idle", activeRunId: null, settledAt: "2026-10-01T00:00:00Z" };
    const out = await prepare(ctx, "feature/x", { token: "tok", shell: { threads: [settled] } });
    assert.equal(out.action, "resume", out.message);
  });
});

describe("fast-forward checks at the last moment (real git)", () => {
  it("refuses when T3's threads can't be read, since one may be working in it", async () => {
    const ctx = setupRepo();
    assert.equal((await prepare(ctx, "feature/x")).action, "create");
    const err = await prepare(ctx, "feature/x", { token: null });
    assert.equal(err.code, "worktree-branch-busy");
    assert.match(err.message, /could not be checked/);
  });

  it("does not fast-forward a worktree that moved to another branch or got changes after planning", () => {
    const ctx = setupRepo();
    gitIn(ctx.repo, "worktree", "add", "-q", "-b", "feature/x", ctx.wt1, "origin/main");
    const main = advanceMain(ctx.repo);
    const plan = { steps: [{ cmd: "merge", args: ["--ff-only", main], cwd: ctx.wt1, branch: "feature/x" }] };
    const before = gitIn(ctx.wt1, "rev-parse", "HEAD");

    gitIn(ctx.wt1, "switch", "-q", "-c", "feature/other");
    assert.throws(
      () => executeWorktreePlan(plan),
      (e) => e.code === "worktree-branch-mismatch" && e.worktreePath === ctx.wt1 && /now "feature\/other"/.test(e.message) && Boolean(e.hint),
    );
    assert.equal(gitIn(ctx.wt1, "rev-parse", "HEAD"), before);

    gitIn(ctx.wt1, "switch", "-q", "feature/x");
    writeFileSync(path.join(ctx.wt1, "new.txt"), "work in progress\n");
    assert.throws(() => executeWorktreePlan(plan), (e) => e.code === "worktree-dirty" && e.worktreePath === ctx.wt1);
    assert.equal(gitIn(ctx.wt1, "rev-parse", "HEAD"), before);
    assert.equal(readFileSync(path.join(ctx.wt1, "new.txt"), "utf8"), "work in progress\n");
  });
});

describe("worktree fetch (real git)", () => {
  it("--explain still answers offline, with a warning; preparing a worktree does not", async () => {
    const ctx = setupRepo();
    gitIn(ctx.repo, "remote", "set-url", "origin", path.join(ctx.root, "gone.git"));
    const explained = await prepare(ctx, undefined, { explainOnly: true });
    assert.equal(explained.ok, true, explained.message);
    assert.match(explained.warning, /git fetch origin failed/);
    const err = await prepare(ctx, "feature/x");
    assert.match(err.message, /git fetch origin --prune failed/);
  });

  it("fetches once per command", async () => {
    const ctx = setupRepo();
    gitIn(ctx.repo, "worktree", "add", "-q", "-b", "feature/done", ctx.wt1, "origin/main");
    const { calls, spawnSync } = recordingSpawn();
    const out = await prepare(ctx, "feature/next", { spawnSync });
    assert.equal(out.action, "reuse", out.message);
    assert.equal(calls.filter((c) => c.args[0] === "fetch").length, 1);
  });
});

/** A repository with no remote at all (a local-only project): `game` on `initial` with one commit; HOME is a fresh dir. */
function setupLocalOnlyRepo(initial = "main") {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "gd-wtlocal-")));
  const repo = path.join(root, "game");
  gitIn(root, "init", "-q", "-b", initial, repo);
  for (const [k, v] of [["user.name", "t"], ["user.email", "t@example.com"], ["commit.gpgsign", "false"]]) gitIn(repo, "config", k, v);
  writeFileSync(path.join(repo, "a.txt"), "a\n");
  gitIn(repo, "add", ".");
  gitIn(repo, "commit", "-qm", "init");
  const home = path.join(root, "home");
  mkdirSync(home);
  return { root, repo, home, wt1: path.join(root, `game-wt-${BOT}-1`), wt2: path.join(root, `game-wt-${BOT}-2`) };
}

describe("worktree in a repository with no origin remote (real git)", () => {
  it("makes a new branch from the local default branch without fetching, and says so", async () => {
    const ctx = setupLocalOnlyRepo();
    const main = gitIn(ctx.repo, "rev-parse", "main");
    const { calls, spawnSync } = recordingSpawn();

    const out = await prepare(ctx, "feature/x", { spawnSync });
    assert.equal(out.ok, true, out.message);
    assert.equal(out.action, "create");
    assert.equal(out.defaultBranch, "main");
    assert.equal(out.base, "main");
    assert.equal(out.baseSha, main);
    assert.equal(out.headSha, main);
    assert.equal(gitIn(out.path, "branch", "--show-current"), "feature/x");
    assert.equal(out.branchedLocally, true);
    assert.match(out.note, /no origin remote/);
    assert.equal(upstreamOf(out.path, "feature/x"), null);
    assert.equal(calls.some((c) => c.args[0] === "fetch"), false);
  });

  it("names the branch itself when none is asked for, and follows a master default", async () => {
    const ctx = setupLocalOnlyRepo("master");
    const out = await prepare(ctx, undefined);
    assert.equal(out.ok, true, out.message);
    assert.equal(out.defaultBranch, "master");
    assert.match(out.branch, /^feature\/bot-/);
    assert.equal(out.headSha, gitIn(ctx.repo, "rev-parse", "master"));
  });

  it("checks out an existing local branch as it is, and honours a local --base", async () => {
    const ctx = setupLocalOnlyRepo();
    const sha = commitOnBranch(ctx.repo, "feat/local");
    const first = gitIn(ctx.repo, "rev-parse", "main");
    advanceLocalMain(ctx.repo);

    const existing = await prepare(ctx, "feat/local");
    assert.equal(existing.ok, true, existing.message);
    assert.equal(gitIn(existing.path, "rev-parse", "HEAD"), sha);
    assert.equal(existing.fastForwarded, false);

    const fresh = await prepare(ctx, "feat/from-first", { base: first });
    assert.equal(fresh.ok, true, fresh.message);
    assert.equal(fresh.headSha, first);

    const bad = await prepare(ctx, "feat/nope", { base: "origin/main" });
    assert.equal(bad.code, "bad-base");
    assert.match(bad.message, /no origin remote/);
    assert.doesNotMatch(bad.message, /failed in/);
  });

  it("reuses a free worktree whose branch is merged into the local default branch, and not one with unmerged commits", async () => {
    const ctx = setupLocalOnlyRepo();
    gitIn(ctx.repo, "worktree", "add", "-q", "-b", "feature/done", ctx.wt1, "main");
    const reused = await prepare(ctx, "feature/next");
    assert.equal(reused.action, "reuse", reused.message);
    assert.equal(reused.path, ctx.wt1);
    assert.equal(gitIn(ctx.wt1, "branch", "--show-current"), "feature/next");

    writeFileSync(path.join(ctx.wt1, "work.txt"), "work\n");
    gitIn(ctx.wt1, "add", ".");
    gitIn(ctx.wt1, "commit", "-qm", "work");
    const created = await prepare(ctx, "feature/other");
    assert.equal(created.action, "create", created.message);
    assert.equal(created.path, ctx.wt2);
  });

  it("compares with the local default branch, not a tag of the same name", async () => {
    const ctx = setupLocalOnlyRepo();
    gitIn(ctx.repo, "worktree", "add", "-q", "-b", "feature/done", ctx.wt1, "main");
    writeFileSync(path.join(ctx.wt1, "work.txt"), "work\n");
    gitIn(ctx.wt1, "add", ".");
    gitIn(ctx.wt1, "commit", "-qm", "work");
    // A tag called main at the worktree's commit, which the branch main does not have.
    gitIn(ctx.repo, "tag", "main", "feature/done");
    const out = await prepare(ctx, "feature/next");
    assert.equal(out.action, "create", out.message);
    assert.equal(out.path, ctx.wt2);
    assert.equal(out.baseSha, gitIn(ctx.repo, "rev-parse", "refs/heads/main"));
  });

  it("takes an explicit --base on a detached HEAD with no main or master", async () => {
    const ctx = setupLocalOnlyRepo("develop");
    const develop = gitIn(ctx.repo, "rev-parse", "develop");
    gitIn(ctx.repo, "switch", "-q", "--detach");
    const out = await prepare(ctx, "feature/x", { base: "develop" });
    assert.equal(out.ok, true, out.message);
    assert.equal(out.headSha, develop);
    assert.equal(out.branchedLocally, true);
    const plain = await prepare(ctx, "feature/y");
    assert.equal(plain.ok, true, plain.message);
    assert.equal(plain.headSha, develop);
  });

  it("finds the checked-out default branch when a tag has its name", async () => {
    const ctx = setupLocalOnlyRepo("develop");
    gitIn(ctx.repo, "tag", "develop");
    const head = gitIn(ctx.repo, "rev-parse", "refs/heads/develop");
    const out = await prepare(ctx, "feature/x");
    assert.equal(out.ok, true, out.message);
    assert.equal(out.defaultBranch, "develop");
    assert.equal(out.headSha, head);
  });

  it("--explain answers with no fetch warning", async () => {
    const ctx = setupLocalOnlyRepo();
    gitIn(ctx.repo, "worktree", "add", "-q", "-b", "feature/done", ctx.wt1, "main");
    const explained = await prepare(ctx, undefined, { explainOnly: true });
    assert.equal(explained.ok, true, explained.message);
    assert.equal(explained.warning, undefined);
    assert.equal(explained.defaultBranch, "main");
    assert.equal(explained.worktrees[0].reusable, true);
  });

  it("refuses --pr with a clear result, since there is nowhere to fetch it from", async () => {
    const ctx = setupLocalOnlyRepo();
    const err = await runWorktreeCommand(
      { botId: BOT, worktreeTag: BOT, repoPath: ctx.repo, pr: 42 },
      { token: "tok", shell: { threads: [] }, resolveBusy: resolveBusyWorktreePaths },
    ).catch((e) => e);
    assert.equal(err.code, "pr-not-found");
    assert.match(err.message, /no origin remote/);
    assert.ok(err.hint);
  });

  it("refuses with a clear result when the repository has no commit to start from", async () => {
    const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "gd-wtempty-")));
    const repo = path.join(root, "game");
    gitIn(root, "init", "-q", "-b", "main", repo);
    mkdirSync(path.join(root, "home"));
    const err = await prepare({ repo, home: path.join(root, "home") }, "feature/x");
    assert.equal(err.code, "bad-base", err.message);
    assert.doesNotMatch(err.message, /failed in/);
  });
});

/** A new commit on the local main; returns its sha. */
function advanceLocalMain(repo, file = "later.txt") {
  writeFileSync(path.join(repo, file), "later\n");
  gitIn(repo, "add", ".");
  gitIn(repo, "commit", "-qm", `add ${file}`);
  return gitIn(repo, "rev-parse", "HEAD");
}

/** spawnSync's result shape from a real run (so a test can watch the calls). */
function execFileSyncResult(cmd, args, opts) {
  try {
    const stdout = execFileSync(cmd, args, { ...opts, stdio: opts?.input === undefined ? ["ignore", "pipe", "pipe"] : undefined });
    return { status: 0, stdout, stderr: "" };
  } catch (e) {
    return { status: e.status ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

describe("listMergedBranches (real git)", () => {
  it("names a merged branch checked out in another worktree without git's `+` marker", () => {
    const ctx = setupRepo();
    gitIn(ctx.repo, "worktree", "add", "-q", "-b", "feature/done", ctx.wt1, "origin/main");
    const merged = listMergedBranches("origin/main", ctx.repo);
    assert.ok(merged.includes("feature/done"), merged.join(","));
    assert.ok(merged.includes("main"));
    assert.equal(merged.some((n) => /^[*+ ]/.test(n)), false);
  });
});

describe("gatherWorktreeState (real git)", () => {
  it("asks which branches are merged once for all the worktrees, and checks an ancestor only for a branch not in that list", () => {
    const ctx = setupRepo();
    const paths = [1, 2, 3, 4].map((n) => path.join(ctx.root, `wt-${n}`));
    gitIn(ctx.repo, "worktree", "add", "-q", "-b", "bot/merged", paths[0], "origin/main");
    gitIn(ctx.repo, "worktree", "add", "-q", "-b", "bot/own-work", paths[1], "origin/main");
    writeFileSync(path.join(paths[1], "own.txt"), "work\n");
    gitIn(paths[1], "add", ".");
    gitIn(paths[1], "commit", "-qm", "own work");
    gitIn(ctx.repo, "worktree", "add", "-q", "-b", "bot/also-merged", paths[2], "origin/main");
    gitIn(ctx.repo, "worktree", "add", "-q", "--detach", paths[3], "origin/main");
    const worktrees = [
      { path: paths[0], branch: "bot/merged" },
      { path: paths[1], branch: "bot/own-work" },
      { path: paths[2], branch: "refs/heads/bot/also-merged" },
      { path: paths[3], branch: null },
    ];
    const asked = [];
    // No gh here: a branch with commits of its own is looked up as a squash merge, and finds none.
    const spawnSync = (cmd, args, opts) => (asked.push([cmd, ...args].join(" ")), cmd === "gh" ? { status: 1, stdout: "", stderr: "" } : execFileSyncResult(cmd, args, opts));
    const state = gatherWorktreeState(ctx.repo, worktrees, { spawnSync });
    assert.equal(asked.filter((a) => a.startsWith("git branch --merged")).length, 1, asked.join("\n"));
    assert.deepEqual(asked.filter((a) => a.includes("merge-base --is-ancestor")), ["git merge-base --is-ancestor bot/own-work origin/main"]);
    assert.deepEqual(paths.map((p) => state.branchAncestorMerged[p]), [true, false, true, false]);
    for (const p of paths) {
      assert.ok(state.mergedBranches[p].includes("bot/merged") && state.mergedBranches[p].includes("main"), p);
      assert.equal(state.mergedBranches[p].includes("bot/own-work"), false, p);
    }
    state.mergedBranches[paths[0]].push("changed");
    assert.equal(state.mergedBranches[paths[1]].includes("changed"), false, "each worktree has its own list");
  });
});

describe("executeWorktreePlan cleanup after a failed worktree add (real git)", () => {
  it("does not delete a branch another process made between the check and the add", () => {
    const ctx = setupRepo();
    const main = gitIn(ctx.repo, "rev-parse", "origin/main");
    const other = commitOnBranch(ctx.repo, "feat/race");
    // What the plan saw: no feat/race. It appears (the commit above) before `add -b` runs.
    let checks = 0;
    const spawnSync = (cmd, args, opts) => {
      if (args[0] === "rev-parse" && args.includes("refs/heads/feat/race") && checks++ === 0) return { status: 1, stdout: "", stderr: "" };
      return execFileSyncResult(cmd, args, opts);
    };
    const plan = {
      steps: [{ cmd: "worktree", args: ["add", "--no-track", "-b", "feat/race", ctx.wt1, main], cwd: ctx.repo, createdBranch: "feat/race", startSha: main }],
    };
    assert.throws(() => executeWorktreePlan(plan, { spawnSync }), (e) => /already exists/.test(e.message) && !/Removed branch/.test(e.message));
    assert.equal(branchSha(ctx.repo, "feat/race"), other);
  });

  it("does not delete an existing pushed branch that a stale plan asked to create with -b", () => {
    const ctx = setupRepo();
    const sha = commitOnBranch(ctx.repo, "feat/work");
    gitIn(ctx.repo, "push", "-q", "-u", "origin", "feat/work");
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
