// `sync --repo-path <p>`: fast-forward only, never over changes, a diverged branch or a thread that holds the checkout.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import http from "node:http";
import path from "node:path";
import { THREAD_ID } from "./fixtures.js";
import { withHome } from "./cli-env.js";
import { commitFile, gitIn, makeRepos } from "./repo-helpers.js";
import { checkoutHolders, runSync } from "../lib/repo/sync.js";
import { runProcess } from "../lib/repo/run.js";
import { worktreeHolders } from "../lib/backend/t3/worktree-busy.js";
import { t3ServerState } from "../lib/backend/t3/health.js";
import { recordSession } from "../lib/state/session-registry.js";
import { upsertThread } from "../lib/state/thread-store.js";

const free = { holders: async () => ({ holders: [], warnings: [] }) };
const refusal = async (fn) => {
  try {
    await fn();
  } catch (e) {
    return e;
  }
  assert.fail("expected a refusal");
};

/** T3's runtime file in `home`, naming `port` (what T3 writes when its server starts). */
function t3Runtime(home, port) {
  const dir = path.join(home, ".t3", "userdata");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "server-runtime.json"), JSON.stringify({ port }));
}

/** A server on a local port answering every request with `status`: T3 running, its answers failing. */
async function answering(status) {
  const server = http.createServer((_req, res) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end("{}");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { port: server.address().port, close: () => new Promise((r) => server.close(r)) };
}

/** A local port nothing listens on (bound, then let go): connecting to it is refused. */
async function closedPort() {
  const s = await answering(200);
  await s.close();
  return s.port;
}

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

  it("given the checkout and branch it was just told, answers as it does without them and asks git less", async () => {
    const answer = (known) => async () => {
      const r = makeRepos();
      commitFile(r.wt, "landed.txt", "x\n");
      gitIn(r.wt, "push", "-q", "origin", "HEAD:main");
      const asked = [];
      const run = (cmd, args, o) => (asked.push(args.join(" ")), runProcess(cmd, args, o));
      const sync = () => runSync({ repoPath: r.app, branch: "main", ...(known ? { known: { checkout: r.app, current: "main" } } : {}) }, { run, ...free });
      const moved = await sync();
      asked.length = 0;
      const still = await sync();
      return { moved, still, asked, head: gitIn(r.app, "rev-parse", "HEAD") };
    };
    const without = await answer(false)();
    const given = await answer(true)();
    const cut = (o) => [o.action, o.branch, o.from === o.to];
    assert.deepEqual(cut(given.moved), ["fast-forwarded", "main", false]);
    assert.deepEqual(cut(given.moved), cut(without.moved));
    assert.deepEqual(cut(given.still), ["up-to-date", "main", true]);
    assert.deepEqual(cut(given.still), cut(without.still));
    assert.equal(given.moved.to, given.head, "the fast-forward's `to` is the new HEAD");
    assert.equal(given.still.from, given.head);
    // Fetch, origin's branch, status and HEAD (once: it is `from`, `local` and `to`).
    assert.equal(given.asked.length, 4, given.asked.join("\n"));
    assert.equal(without.asked.length, 6, "without them it also asks for the checkout and the branch");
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
    // T3 runs but can't be asked (no key here, and it answers with an error).
    const t3 = await answering(500);
    t3Runtime(r.home, t3.port);
    await withHome(r.home, async () => {
      assert.deepEqual((await checkoutHolders(r.wt)).holders, []);
      recordSession({ bot: "CoreBot", backend: "claude", threadId: "claude-s1", sessionId: "s1", worktree: r.wt, state: "idle" });
      recordSession({ bot: "GuideBot", backend: "codex", threadId: "codex-s2", sessionId: "s2", worktree: r.wt, state: "stopped" });
      upsertThread({ bot: "KitBot",  threadId: THREAD_ID, backend: "t3", worktreePath: r.wt, branch: "feature" });
      const { holders, warnings } = await checkoutHolders(r.wt);
      assert.deepEqual(holders.map((h) => [h.backend, h.threadId]).sort(), [["claude", "claude-s1"], ["t3", THREAD_ID]]);
      assert.equal(warnings.length, 1, "T3 had no key, so its logged thread counts");
      assert.deepEqual((await checkoutHolders(r.app)).holders, [], "the main checkout is nobody's");
    }).finally(t3.close);
  });

  it("T3 running but failing: a logged thread launched in a project's own folder may be running in a main checkout, not in a worktree", async () => {
    const r = makeRepos();
    const t3 = await answering(503);
    t3Runtime(r.home, t3.port);
    await withHome(r.home, async () => {
      upsertThread({ bot: "KitBot",  threadId: THREAD_ID, backend: "t3", workspace: "local", branch: "main" });
      const main = await worktreeHolders(null, r.app);
      assert.equal(main.checked, false);
      assert.deepEqual(main.holders.map((h) => h.threadId), [THREAD_ID]);
      assert.deepEqual((await worktreeHolders(null, r.wt)).holders, [], "a linked worktree is no project's folder");
      // T3 refuses the key: it runs, so its logged threads still hold the checkout.
      const refused = await answering(401);
      t3Runtime(r.home, refused.port);
      try {
        assert.deepEqual((await worktreeHolders("key", r.app)).holders.map((h) => h.threadId), [THREAD_ID]);
      } finally {
        await refused.close();
      }
    }).finally(t3.close);
  });

  it("T3 not running: no turn can be going, so its logged threads that aren't settled don't hold the checkout, and sync fast-forwards it", async () => {
    const r = makeRepos();
    await withHome(r.home, async () => {
      upsertThread({ bot: "KitBot", threadId: THREAD_ID, backend: "t3", workspace: "local", branch: "main" });
      upsertThread({ bot: "KitBot", threadId: "th_wt", backend: "t3", worktreePath: r.wt, branch: "feature" });
      // Never started (no runtime file), and stopped (the file names a port nothing listens on), with or without a key.
      for (const runtime of [null, await closedPort()]) {
        if (runtime) t3Runtime(r.home, runtime);
        for (const p of [r.app, r.wt]) {
          const held = await checkoutHolders(p);
          assert.deepEqual(held.holders, [], `${runtime ? "stopped" : "never started"}: ${path.basename(p)}`);
          assert.match(held.warnings.join("\n"), /T3 is not running/);
          const viaKey = await worktreeHolders("key", p);
          assert.deepEqual([viaKey.holders, viaKey.stopped], [[], true]);
        }
      }
      const before = gitIn(r.app, "rev-parse", "HEAD");
      const ahead = commitFile(r.wt, "landed.txt", "x\n");
      gitIn(r.wt, "push", "-q", "origin", "HEAD:main");
      const out = await runSync({ repoPath: r.app });
      assert.deepEqual([out.action, out.from, out.to], ["fast-forwarded", before, ahead]);
      assert.match(out.warnings.join("\n"), /T3 is not running/);

      // The other checks stay: a dirty tree is still refused with T3 off.
      commitFile(r.wt, "more.txt", "y\n");
      gitIn(r.wt, "push", "-q", "origin", "HEAD:main");
      writeFileSync(path.join(r.app, "package.json"), "{}\n");
      assert.equal((await refusal(() => runSync({ repoPath: r.app }))).code, "sync-dirty");
    });
  });

  it("T3 running but its answer fails: its logged threads still hold the checkout, and sync refuses it", async () => {
    const r = makeRepos();
    const t3 = await answering(500);
    t3Runtime(r.home, t3.port);
    await withHome(r.home, async () => {
      upsertThread({ bot: "KitBot", threadId: THREAD_ID, backend: "t3", workspace: "local", branch: "main" });
      commitFile(r.wt, "landed.txt", "x\n");
      gitIn(r.wt, "push", "-q", "origin", "HEAD:main");
      const head = gitIn(r.app, "rev-parse", "HEAD");
      const e = await refusal(() => runSync({ repoPath: r.app }));
      assert.equal(e.code, "sync-held");
      assert.deepEqual(e.details.holders.map((h) => h.threadId), [THREAD_ID]);
      assert.equal(gitIn(r.app, "rev-parse", "HEAD"), head);
    }).finally(t3.close);
  });

  it("whether T3 runs: only a missing runtime file or a refused connection says stopped", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-t3-runtime-"));
    const file = path.join(dir, "server-runtime.json");
    writeFileSync(file, "{}");
    const runtime = (port) => ({ runtimeFile: file, readServerRuntime: () => ({ baseUrl: `http://127.0.0.1:${port}` }) });
    assert.equal(await t3ServerState({}, { runtimeFile: path.join(dir, "none.json") }), "stopped");
    assert.equal(await t3ServerState({}, { runtimeFile: file, readServerRuntime: () => JSON.parse("{") }), "unknown", "a damaged file says nothing");
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      // A folder it may not look into: the file may well be there, T3 running.
      const locked = path.join(dir, "locked");
      mkdirSync(locked);
      chmodSync(locked, 0o000);
      try {
        assert.equal(await t3ServerState({}, { runtimeFile: path.join(locked, "server-runtime.json") }), "unknown");
      } finally {
        chmodSync(locked, 0o700);
      }
    }
    assert.equal(await t3ServerState({}, runtime(await closedPort())), "stopped");
    const up = await answering(500);
    try {
      assert.equal(await t3ServerState({}, runtime(up.port)), "running");
    } finally {
      await up.close();
    }
    const timedOut = async () => {
      throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    };
    assert.equal(await t3ServerState({}, { ...runtime(1), fetch: timedOut }), "unknown", "no answer in time may be a busy T3");
    const reset = async () => {
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }) });
    };
    assert.equal(await t3ServerState({}, { ...runtime(1), fetch: reset }), "unknown");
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
