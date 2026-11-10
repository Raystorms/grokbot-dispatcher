// A fork's checkout: new worktrees start from the project's upstream, `--pr <n>` bases one on a pull request's head
// (contributor forks included), and a worktree whose folder a cleanup removed is made again on its branch. Real git
// repositories in a temp folder; nothing reaches GitHub (an owner/name upstream is pointed at a local repository).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { withHome } from "./cli-env.js";
import { guardChildProcesses } from "./helpers/child-guard.js";
import { commitFile, gitIn, makeRepos } from "./repo-helpers.js";
import { runWorktreeCommand } from "../lib/worktree/command.js";
import { recreateMissingWorktree } from "../lib/worktree/recreate.js";
import { projectUpstream, setProjectUpstream } from "../lib/state/settings.js";
import { run as projectCmd } from "../lib/cli/commands/project.js";

guardChildProcesses();

const BOT = "CoreBot";

/**
 * makeRepos' `origin.git` (the fork, lagging) plus `upstream.git` (the repository it was forked from): upstream's main
 * has a commit the fork lacks, and pull request 7 from a contributor's fork, whose head is only in upstream.
 */
function forkRepos() {
  const r = makeRepos();
  gitIn(r.app, "remote", "set-head", "origin", "main");
  const upstream = path.join(r.root, "upstream.git");
  gitIn(r.root, "clone", "-q", "--bare", r.origin, upstream);
  const work = path.join(r.root, "upstream-work");
  gitIn(r.root, "clone", "-q", upstream, work);
  const upstreamMain = commitFile(work, "upstream.txt", "only upstream has this\n", { push: "main" });
  gitIn(work, "checkout", "-q", "-b", "contrib");
  const prHead = commitFile(work, "contrib.txt", "from a contributor's fork\n");
  // GitHub keeps a pull request's head as refs/pull/<n>/head in the base repository.
  gitIn(work, "push", "-q", "origin", `${prHead}:refs/pull/7/head`);
  return { ...r, upstream, upstreamMain, prHead };
}

const prepare = (r, opts, deps = {}) => runWorktreeCommand({ botId: BOT, worktreeTag: BOT, repoPath: r.app, ...opts }, deps);

describe("project upstream", () => {
  it("a new worktree starts from the upstream's default branch, fetched first, not the fork's stale main", async () => {
    const r = forkRepos();
    gitIn(r.app, "remote", "add", "upstream", r.upstream);
    await withHome(r.home, async () => {
      setProjectUpstream(r.app, "upstream");
      const out = await prepare(r, { branch: "fix/thing" });
      assert.equal(out.action, "create");
      assert.equal(out.base, "upstream/main");
      assert.equal(out.baseSha, r.upstreamMain);
      assert.equal(gitIn(out.path, "rev-parse", "HEAD"), r.upstreamMain);
      assert.deepEqual(out.upstream, { name: "upstream", defaultBranch: "main" });
      // A branch origin already has is still started from origin's copy.
      gitIn(r.app, "push", "-q", "origin", "main:refs/heads/on-origin");
      const onOrigin = await prepare(r, { branch: "on-origin" });
      assert.equal(onOrigin.base, "origin/on-origin");
      // ...without the upstream being asked: one out of reach doesn't block it (Codex review).
      gitIn(r.app, "remote", "set-url", "upstream", path.join(r.root, "nowhere.git"));
      gitIn(r.app, "push", "-q", "origin", "main:refs/heads/on-origin-2");
      // Another bot's worktree (this bot's two are claimed for 30 minutes).
      const offline = await prepare(r, { branch: "on-origin-2", botId: "GuideBot", worktreeTag: "GuideBot" });
      assert.equal(offline.base, "origin/on-origin-2");
      assert.equal(Object.hasOwn(offline, "upstream"), false);
    });
  });

  it("still starts a new branch from the upstream when the repository has no origin", async () => {
    const r = forkRepos();
    gitIn(r.app, "remote", "add", "upstream", r.upstream);
    gitIn(r.app, "remote", "remove", "origin");
    await withHome(r.home, async () => {
      setProjectUpstream(r.app, "upstream");
      const out = await prepare(r, { branch: "fix/thing" });
      assert.equal(out.action, "create");
      assert.equal(out.baseSha, r.upstreamMain);
      assert.deepEqual(out.upstream, { name: "upstream", defaultBranch: "main" });
      assert.equal(out.branchedLocally, undefined);
      assert.equal(out.note, undefined);

      // A pull request fetched from the upstream is not "local" either.
      const pr = await prepare(r, { pr: 7, botId: "GuideBot", worktreeTag: "GuideBot" });
      assert.equal(pr.baseSha, r.prHead);
      assert.equal(pr.pr.from, "upstream");
      assert.equal(pr.branchedLocally, undefined);
      assert.equal(pr.note, undefined);
    });
  });

  it("is found from a worktree of the repository too, as next --branch passes one (Codex review)", async () => {
    const r = forkRepos();
    gitIn(r.app, "remote", "add", "upstream", r.upstream);
    await withHome(r.home, async () => {
      setProjectUpstream(r.app, "upstream");
      const out = await runWorktreeCommand({ botId: BOT, worktreeTag: BOT, repoPath: r.wt, branch: "fix/from-worktree" });
      assert.equal(out.base, "upstream/main");
      assert.equal(out.baseSha, r.upstreamMain);
    });
  });

  it("takes a GitHub owner/name without adding a remote, and refuses one it can't fetch", async () => {
    const r = forkRepos();
    // The test's stand-in for GitHub: git reads the https link from the local repository.
    gitIn(r.app, "config", `url.${r.upstream}.insteadOf`, "https://github.com/example/app.git");
    await withHome(r.home, async () => {
      setProjectUpstream(r.app, "example/app");
      const out = await prepare(r, { branch: "fix/slug" });
      assert.equal(out.base, "refs/grokbot-dispatcher/upstream/main");
      assert.equal(out.baseSha, r.upstreamMain);
      assert.equal(gitIn(r.app, "remote"), "origin", "no remote was added");
      setProjectUpstream(r.app, "nosuchremote");
      await assert.rejects(prepare(r, { branch: "fix/other" }), (e) => e.code === "upstream-unreachable" && /nosuchremote/.test(e.message));
    });
  });

  it("is kept per repository folder, and `project upstream` shows, sets and clears it", async () => {
    const r = forkRepos();
    await withHome(r.home, async () => {
      assert.deepEqual(await projectCmd({ positional: ["project", "upstream"], values: { path: r.app }, flags: {} }), { ok: true, path: r.app, upstream: null });
      const set = await projectCmd({ positional: ["project", "upstream"], values: { path: `${r.app}${path.sep}`, upstream: "example/app" }, flags: {} });
      assert.equal(set.upstream, "example/app");
      assert.equal(projectUpstream(r.app), "example/app", "the same folder, however it is written");
      assert.equal(projectUpstream(r.wt), null, "another folder has its own");
      await assert.rejects(async () => setProjectUpstream(r.app, "not a remote!"), /remote name or <owner>\/<name>/);
      const off = await projectCmd({ positional: ["project", "upstream"], values: { path: r.app }, flags: { off: true } });
      assert.equal(off.upstream, null);
      assert.equal(projectUpstream(r.app), null);
    });
  });
});

describe("worktree --pr", () => {
  it("bases the worktree on a contributor's pull request head fetched from upstream, on branch pr-<n>", async () => {
    const r = forkRepos();
    gitIn(r.app, "remote", "add", "upstream", r.upstream);
    await withHome(r.home, async () => {
      setProjectUpstream(r.app, "upstream");
      const out = await prepare(r, { pr: 7 });
      assert.equal(out.branch, "pr-7");
      assert.equal(out.baseSha, r.prHead);
      assert.equal(gitIn(out.path, "rev-parse", "HEAD"), r.prHead);
      assert.equal(gitIn(out.path, "branch", "--show-current"), "pr-7");
      assert.deepEqual(out.pr, { number: 7, from: "upstream", headSha: r.prHead });
      // Again later, after the contributor pushed more: the same branch is fast-forwarded to the new head.
      const work = path.join(r.root, "upstream-work");
      const newer = commitFile(work, "contrib2.txt", "more\n");
      gitIn(work, "push", "-q", "origin", `${newer}:refs/pull/7/head`);
      gitIn(out.path, "switch", "-q", "--detach");
      const again = await prepare(r, { pr: 7, branch: "pr-7" });
      assert.equal(gitIn(again.path, "rev-parse", "pr-7"), newer);
    });
  });

  it("fetches from origin when no upstream is set, and says so when there is no such pull request", async () => {
    const r = forkRepos();
    gitIn(r.wt, "push", "-q", "origin", `${r.head}:refs/pull/3/head`);
    await withHome(r.home, async () => {
      const out = await prepare(r, { pr: 3, branch: "review-3" });
      assert.equal(out.branch, "review-3");
      assert.equal(out.baseSha, r.head);
      assert.equal(out.pr.from, "origin");
      await assert.rejects(prepare(r, { pr: 99 }), (e) => e.code === "pr-not-found" && /#99/.test(e.message) && /project upstream/.test(e.hint));
    });
  });
});

describe("a worktree whose folder is gone", () => {
  it("is made again at its path from the local branch, with git's stale registration replaced and nothing deleted", () => {
    const r = forkRepos();
    writeFileSync(path.join(r.app, "keep.txt"), "untracked in the main checkout\n");
    rmSync(r.wt, { recursive: true, force: true });
    const out = recreateMissingWorktree({ worktreePath: r.wt, branch: "feature" });
    assert.deepEqual([out.branch, out.from, out.headSha], ["feature", "local", r.head]);
    assert.equal(path.basename(out.repoPath), "app", "found next to it, by the bot worktree's name");
    assert.equal(gitIn(r.wt, "branch", "--show-current"), "feature");
    assert.ok(existsSync(path.join(r.app, "keep.txt")), "the main checkout is untouched");
    assert.equal(recreateMissingWorktree({ worktreePath: r.wt, branch: "feature" }), null, "there: nothing to do");
  });

  it("is made from origin's branch when the local one is gone too, and refuses when the branch is gone everywhere", () => {
    const r = forkRepos();
    rmSync(r.wt, { recursive: true, force: true });
    gitIn(r.app, "worktree", "prune");
    gitIn(r.app, "branch", "-D", "feature");
    const out = recreateMissingWorktree({ worktreePath: r.wt, branch: "feature" });
    assert.deepEqual([out.from, out.headSha], ["origin", r.head]);
    assert.equal(gitIn(r.wt, "rev-parse", "--abbrev-ref", "feature@{upstream}"), "origin/feature");

    const gone = path.join(r.root, "app-wt-CoreBot-2");
    assert.throws(() => recreateMissingWorktree({ worktreePath: gone, branch: "deleted-everywhere" }), (e) => e.code === "worktree-branch-gone" && e.worktreePath === gone);
    assert.ok(!existsSync(gone));
    assert.throws(() => recreateMissingWorktree({ worktreePath: gone, branch: null }), (e) => e.code === "worktree-missing");
    assert.throws(() => recreateMissingWorktree({ worktreePath: path.join(r.root, "elsewhere", "x"), branch: "feature" }), (e) => e.code === "worktree-missing" && /no repository/.test(e.message));
  });

  it("isn't made from a copy of origin's branch fetched before, once origin no longer has it (Codex review)", () => {
    const r = forkRepos();
    rmSync(r.wt, { recursive: true, force: true });
    gitIn(r.app, "worktree", "prune");
    gitIn(r.app, "branch", "-D", "feature");
    gitIn(r.app, "fetch", "-q", "origin");
    assert.ok(gitIn(r.app, "rev-parse", "refs/remotes/origin/feature"), "a stale copy is still cached");
    // Deleted on origin from elsewhere, without this checkout fetching since.
    gitIn(r.origin, "update-ref", "-d", "refs/heads/feature");
    assert.throws(() => recreateMissingWorktree({ worktreePath: r.wt, branch: "feature" }), (e) => e.code === "worktree-branch-gone");
    assert.ok(!existsSync(r.wt));
  });

  it("splits a bot worktree's name at its last -wt-, so a worktree of app-wt-tools is not made from app (Codex review)", () => {
    const r = forkRepos();
    const tools = path.join(r.root, "app-wt-tools");
    gitIn(r.root, "clone", "-q", r.origin, tools);
    gitIn(tools, "branch", "-q", "feature", "origin/feature");
    const wt = path.join(r.root, "app-wt-tools-wt-CoreBot-1");
    const out = recreateMissingWorktree({ worktreePath: wt, branch: "feature" });
    assert.equal(path.basename(out.repoPath), "app-wt-tools");
    assert.match(gitIn(tools, "worktree", "list"), /app-wt-tools-wt-CoreBot-1/);
    // Its branch gone from app-wt-tools: refused, never made from app's branch of that name.
    rmSync(wt, { recursive: true, force: true });
    gitIn(tools, "worktree", "prune");
    gitIn(tools, "branch", "-D", "feature");
    gitIn(tools, "remote", "remove", "origin");
    assert.throws(() => recreateMissingWorktree({ worktreePath: wt, branch: "feature" }), (e) => e.code === "worktree-branch-gone");
    assert.doesNotMatch(gitIn(r.app, "worktree", "list"), /app-wt-tools-wt-CoreBot-1/);
  });

  it("refuses when its branch is checked out in another worktree that is there", () => {
    const r = forkRepos();
    const other = path.join(r.root, "other-checkout");
    rmSync(r.wt, { recursive: true, force: true });
    gitIn(r.app, "worktree", "prune");
    gitIn(r.app, "worktree", "add", "-q", other, "feature");
    assert.throws(() => recreateMissingWorktree({ worktreePath: r.wt, branch: "feature" }), (e) => e.code === "worktree-branch-checked-out" && e.message.includes(other));
    assert.ok(!existsSync(r.wt));
  });

  it("finds the repository in the project's folder for a worktree not named after it, and leaves an unregistered path alone when asked", () => {
    const r = forkRepos();
    const odd = path.join(r.root, "somewhere", "my-tree");
    mkdirSync(path.dirname(odd), { recursive: true });
    gitIn(r.app, "worktree", "add", "-q", "-b", "odd", odd, "main");
    rmSync(odd, { recursive: true, force: true });
    assert.throws(() => recreateMissingWorktree({ worktreePath: odd, branch: "odd" }), (e) => e.code === "worktree-missing");
    assert.equal(recreateMissingWorktree({ worktreePath: path.join(r.root, "typo"), branch: "odd", candidates: [r.app], onlyRegistered: true }), null);
    assert.equal(recreateMissingWorktree({ worktreePath: odd, branch: "odd", candidates: [r.app] }).from, "local");
  });

  it("the worktree command makes the requested branch's own gone worktree again and resumes it; other gone ones are skipped", async () => {
    const r = forkRepos();
    const second = path.join(r.root, "app-wt-CoreBot-2");
    gitIn(r.app, "worktree", "add", "-q", "-b", "other", second, "main");
    rmSync(second, { recursive: true, force: true });
    rmSync(r.wt, { recursive: true, force: true });
    // Every thread was read and none holds a worktree (resuming one needs that known).
    const free = { resolveBusy: async () => ({ busyPaths: new Set(), heldPaths: new Set(), releasedPaths: new Set(), threadsChecked: true, pathReasons: new Map(), t3Reachable: true }) };
    await withHome(r.home, async () => {
      const out = await prepare(r, { branch: "feature" }, free);
      assert.equal(out.action, "resume");
      assert.equal(path.resolve(out.path), path.resolve(r.wt));
      assert.deepEqual(out.recreated, { from: "local" });
      assert.equal(gitIn(r.wt, "rev-parse", "HEAD"), r.head);
      // A new branch: the gone app-wt-CoreBot-2 has no state to read, so it is not reused.
      const fresh = await prepare(r, { branch: "fresh" }, free);
      assert.equal(fresh.action, "create");
      assert.notEqual(path.resolve(fresh.path), path.resolve(second));
      assert.ok(!existsSync(second));
    });
  });
});
