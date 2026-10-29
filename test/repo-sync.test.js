// `sync --repo-path <p>`: fast-forward only, never over changes, a diverged branch or a thread that holds the checkout.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { THREAD_ID } from "./fixtures.js";
import { withHome } from "./cli-env.js";
import { commitFile, gitIn, makeRepos } from "./repo-helpers.js";
import { checkoutHolders, runSync } from "../lib/repo/sync.js";
import { worktreeHolders } from "../lib/backend/t3/worktree-busy.js";
import { recordSession } from "../lib/state/session-registry.js";
import { appendThreadRecord } from "../lib/state/thread-log.js";

const free = { holders: async () => ({ holders: [], warnings: [] }) };
const refusal = async (fn) => {
  try {
    await fn();
  } catch (e) {
    return e;
  }
  assert.fail("expected a refusal");
};

describe("sync", () => {
  it("fast-forwards the main checkout to origin, keeping untracked files", async () => {
    const r = makeRepos();
    const before = gitIn(r.app, "rev-parse", "HEAD");
    const ahead = commitFile(r.wt, "landed.txt", "x\n");
    gitIn(r.wt, "push", "-q", "origin", "HEAD:main");
    writeFileSync(path.join(r.app, "scratch.txt"), "keep me\n");
    const out = await runSync({ repoPath: r.app }, free);
    assert.deepEqual([out.action, out.branch, out.from, out.to], ["fast-forwarded", "main", before, ahead]);
    assert.equal(gitIn(r.app, "rev-parse", "HEAD"), ahead);
    assert.equal(readFileSync(path.join(r.app, "scratch.txt"), "utf8"), "keep me\n");
    assert.equal((await runSync({ repoPath: r.app }, free)).action, "up-to-date");
  });

  it("refuses over uncommitted changes, and moves nothing", async () => {
    const r = makeRepos();
    commitFile(r.wt, "landed.txt", "x\n");
    gitIn(r.wt, "push", "-q", "origin", "HEAD:main");
    writeFileSync(path.join(r.app, "package.json"), "{}\n");
    const head = gitIn(r.app, "rev-parse", "HEAD");
    const e = await refusal(() => runSync({ repoPath: r.app }, free));
    assert.equal(e.code, "sync-dirty");
    assert.equal(gitIn(r.app, "rev-parse", "HEAD"), head);
    assert.equal(readFileSync(path.join(r.app, "package.json"), "utf8"), "{}\n");
  });

  it("refuses a diverged branch, and reports one that is only ahead", async () => {
    const r = makeRepos();
    const local = commitFile(r.app, "local.txt", "mine\n");
    assert.equal((await runSync({ repoPath: r.app }, free)).action, "ahead");
    commitFile(r.wt, "landed.txt", "x\n");
    gitIn(r.wt, "push", "-q", "origin", "HEAD:main");
    const e = await refusal(() => runSync({ repoPath: r.app }, free));
    assert.equal(e.code, "sync-diverged");
    assert.equal(gitIn(r.app, "rev-parse", "HEAD"), local);
  });

  it("switches a clean checkout to --branch, making it track origin's when there is no local one", async () => {
    const r = makeRepos();
    gitIn(r.wt, "push", "-q", "origin", "HEAD:release");
    const out = await runSync({ repoPath: r.app, branch: "release" }, free);
    assert.deepEqual([out.action, out.branch, out.switchedFrom], ["created", "release", "main"]);
    assert.equal(gitIn(r.app, "rev-parse", "--abbrev-ref", "release@{upstream}"), "origin/release");
    const e = await refusal(() => runSync({ repoPath: r.app, branch: "feature" }, free));
    assert.equal(e.code, "worktree-branch-checked-out", "feature is the worktree's");
    assert.equal((await refusal(() => runSync({ repoPath: r.app, branch: "nope" }, free))).code, "sync-branch-missing");
  });

  it("syncs a worktree in place", async () => {
    const r = makeRepos();
    const theirs = commitFile(r.app, "other.txt", "y\n");
    gitIn(r.app, "push", "-q", "origin", "main:feature", "--force");
    gitIn(r.wt, "reset", "-q", "--hard", "main~0");
    const out = await runSync({ repoPath: path.join(r.wt, "sub-does-not-matter", "..") }, free);
    assert.equal(out.checkout, r.wt);
    assert.equal(out.to, theirs);
  });

  it("refuses a checkout a thread holds, before fetching anything", async () => {
    const r = makeRepos();
    const ran = [];
    const run = async (cmd, args, opts) => {
      ran.push(args[0]);
      const { runProcess } = await import("../lib/repo/run.js");
      return runProcess(cmd, args, opts);
    };
    const e = await refusal(() => runSync({ repoPath: r.wt }, { run, holders: async () => ({ holders: [{ backend: "t3", threadId: "th_1", reason: "thread th_1 is not settled (idle)" }], warnings: [] }) }));
    assert.equal(e.code, "sync-held");
    assert.deepEqual(e.details.holders.map((h) => h.threadId), ["th_1"]);
    assert.equal(ran.includes("fetch"), false);
  });

  it("never deletes: a branch gone from origin keeps its remote ref, even with fetch.prune set", async () => {
    const r = makeRepos();
    gitIn(r.app, "config", "fetch.prune", "true");
    gitIn(r.app, "push", "-q", "origin", "main:gone");
    gitIn(r.app, "fetch", "-q", "origin");
    gitIn(r.origin, "branch", "-q", "-D", "gone");
    await runSync({ repoPath: r.app }, free);
    assert.equal(gitIn(r.app, "branch", "-r", "--list", "origin/gone"), "origin/gone");
    assert.ok(existsSync(r.wt));
  });
});

describe("which threads hold a checkout", () => {
  it("every backend is asked: a Claude Code or Codex session that isn't settled, and a logged T3 thread T3 can't vouch for", async () => {
    const r = makeRepos();
    await withHome(r.home, async () => {
      assert.deepEqual((await checkoutHolders(r.wt)).holders, []);
      recordSession({ bot: "CoreBot", backend: "claude", threadId: "claude-s1", sessionId: "s1", worktree: r.wt, state: "idle" });
      recordSession({ bot: "GuideBot", backend: "codex", threadId: "codex-s2", sessionId: "s2", worktree: r.wt, state: "stopped" });
      appendThreadRecord("KitBot", { threadId: THREAD_ID, backend: "t3", worktreePath: r.wt, branch: "feature" });
      const { holders, warnings } = await checkoutHolders(r.wt);
      assert.deepEqual(holders.map((h) => [h.backend, h.threadId]).sort(), [["claude", "claude-s1"], ["t3", THREAD_ID]]);
      assert.equal(warnings.length, 1, "T3 had no key, so its logged thread counts");
      assert.deepEqual((await checkoutHolders(r.app)).holders, [], "the main checkout is nobody's");
    });
  });

  it("T3 unreachable: a logged thread launched in a project's own folder may be running in a main checkout, not in a worktree", async () => {
    const r = makeRepos();
    await withHome(r.home, async () => {
      appendThreadRecord("KitBot", { threadId: THREAD_ID, backend: "t3", workspace: "local", branch: "main" });
      const main = await worktreeHolders(null, r.app);
      assert.equal(main.checked, false);
      assert.deepEqual(main.holders.map((h) => h.threadId), [THREAD_ID]);
      assert.deepEqual((await worktreeHolders(null, r.wt)).holders, [], "a linked worktree is no project's folder");
    });
  });

  it("T3: a thread that isn't settled holds its worktree; a thread in the project folder only while it runs", async () => {
    const shell = {
      projects: [{ id: "proj_1", workspaceRoot: "/Users/me/app" }],
      threads: [
        { id: "th_1", projectId: "proj_1", worktreePath: "/Users/me/app-wt-CoreBot-1", status: "idle" },
        { id: "th_2", projectId: "proj_1", worktreePath: "/Users/me/app-wt-CoreBot-2", status: "idle", settledAt: "2026-10-01T00:00:00.000Z" },
        { id: "th_3", projectId: "proj_1", worktreePath: null, status: "idle" },
        { id: "th_4", projectId: "proj_1", worktreePath: null, status: "running", activeRunId: "run_1" },
      ],
      archivedThreads: [],
    };
    const held = async (p) => (await worktreeHolders("key", p, { shell })).holders.map((h) => h.threadId);
    assert.deepEqual(await held("/Users/me/app-wt-CoreBot-1"), ["th_1"]);
    assert.deepEqual(await held("/Users/me/app-wt-CoreBot-2"), []);
    assert.deepEqual(await held("/Users/me/app"), ["th_4"]);
  });
});
