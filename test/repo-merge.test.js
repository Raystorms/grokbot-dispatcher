// `merge --bot <id> --pr <n>`: gate, merge at the gated head, settle the PR's thread, sync; never from inside a thread.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BOT_ID, OTHER_THREAD_ID, THREAD_ID } from "./fixtures.js";
import { cliEnv, withHome } from "./cli-env.js";
import { guardChildProcesses } from "./helpers/child-guard.js";
import { fakeGh, gitIn, makeRepos, prFields, quick } from "./repo-helpers.js";
import { resolveMergeMethod } from "../lib/repo/merge-method.js";
import { runMerge } from "../lib/repo/merge.js";
import { setMergeMethod } from "../lib/state/settings.js";
import { assertNotInThread, insideThread } from "../lib/repo/thread-guard.js";
import { markSession, recordSession } from "../lib/state/session-registry.js";
import { rpcFailureError } from "../lib/backend/t3/ws-rpc.js";
import { ARCHIVED_NOTE, getThread, setKeepOpen, settleThreads, upsertThread } from "../lib/state/thread-store.js";

guardChildProcesses();

const BIN = fileURLToPath(new URL("../bin/grokbot-dispatcher.mjs", import.meta.url));
const BOT = "CoreBot";
const refusal = async (fn) => {
  try {
    await fn();
  } catch (e) {
    return e;
  }
  assert.fail("expected a refusal");
};

/** A backend worker for one thread: its summary, and the settles it was asked for. */
function fakeThreads(summaries) {
  const settled = [];
  const openThreadWorker = async (threadId) => ({
    threadId,
    worker: {
      connect: async () => {},
      threads: { get: async (id) => summaries[id] ?? null },
      organize: {
        settle: async (id) => {
          if (summaries[id]?.settleError) throw summaries[id].settleError;
          settled.push(id);
          return summaries[id]?.settleResult;
        },
      },
    },
  });
  return { openThreadWorker, settled };
}

describe("merge", () => {
  it("gates, merges at the gated head, settles the thread that owns the branch, then syncs and restarts the watcher", async () => {
    const r = makeRepos();
    const merged = prFields(r.head, { state: "MERGED", mergeCommit: { oid: "c".repeat(40) }, mergedAt: "2026-10-30T10:00:00Z" });
    let mergedYet = false;
    const { run, calls } = fakeGh(() => (mergedYet ? merged : prFields(r.head)), {
      onMerge: () => {
        mergedYet = true;
        return { code: 0 };
      },
    });
    const threads = fakeThreads({
      [THREAD_ID]: {
        id: THREAD_ID, worktreePath: r.wt, branch: "feature", settled: false,
        settleResult: { deletedScheduledTasks: ["task_deleted"], warnings: ["Could not delete task_held."] },
      },
      [OTHER_THREAD_ID]: { id: OTHER_THREAD_ID, worktreePath: path.join(r.root, "elsewhere"), branch: "other", settled: false },
    });
    const synced = [];
    await withHome(r.home, async () => {
      upsertThread({ bot: BOT,  threadId: THREAD_ID, backend: "t3", worktreePath: r.wt, branch: "feature" });
      upsertThread({ bot: BOT,  threadId: OTHER_THREAD_ID, backend: "t3", worktreePath: path.join(r.root, "elsewhere"), branch: "other" });
      const out = await runMerge(
        { bot: BOT, pr: 7, repoPath: r.app, syncPaths: [r.app], restartWatcher: true },
        {
          ...quick,
          run,
          env: {},
          cwd: r.root,
          ...threads,
          sync: async ({ repoPath }) => {
            synced.push(repoPath);
            return { checkout: repoPath, action: "fast-forwarded" };
          },
          restart: async ({ oldHead }) => ({ oldPid: 1, newPid: 2, running: true, oldHead, newHead: oldHead }),
        },
      );
      assert.equal(out.merged, true);
      assert.equal(out.gate.passed, true);
      assert.deepEqual(calls.find((a) => a[1] === "merge"), ["pr", "merge", "7", "--merge", "--match-head-commit", r.head], "a merge commit by default");
      assert.equal(calls.some((a) => a.includes("--delete-branch")), false, "no branch is deleted");
      assert.deepEqual(threads.settled, [THREAD_ID]);
      assert.deepEqual(out.settled, [THREAD_ID]);
      assert.deepEqual(out.deletedScheduledTasks, ["task_deleted"]);
      assert.ok(out.warnings.includes(`Thread ${THREAD_ID}: Could not delete task_held.`));
      assert.deepEqual(synced, [r.app]);
      assert.deepEqual([out.watcher.oldPid, out.watcher.newPid], [1, 2]);
      assert.equal(out.mergeCommit, "c".repeat(40));
      assert.match(out.summary, /^Merged PR #7 \(merge\)/);
      assert.deepEqual([out.method, out.methodSource], ["merge", "default"]);
    });
  });

  it("a thread the bot keeps open (keep-open) is left unsettled and listed in keptOpen", async () => {
    const r = makeRepos();
    const merged = prFields(r.head, { state: "MERGED", mergeCommit: { oid: "c".repeat(40) }, mergedAt: "2026-10-30T10:00:00Z" });
    let mergedYet = false;
    const { run } = fakeGh(() => (mergedYet ? merged : prFields(r.head)), {
      onMerge: () => {
        mergedYet = true;
        return { code: 0 };
      },
    });
    const threads = fakeThreads({ [THREAD_ID]: { id: THREAD_ID, worktreePath: r.wt, branch: "feature", settled: false } });
    await withHome(r.home, async () => {
      upsertThread({ bot: BOT, threadId: THREAD_ID, backend: "t3", worktreePath: r.wt, branch: "feature" });
      setKeepOpen(THREAD_ID, true);
      const out = await runMerge({ bot: BOT, pr: 7, repoPath: r.app }, { ...quick, run, env: {}, cwd: r.root, ...threads });
      assert.equal(out.merged, true);
      assert.deepEqual(threads.settled, [], "not settled");
      assert.deepEqual(out.settled, []);
      assert.deepEqual(out.keptOpen, [THREAD_ID]);
      assert.equal(getThread(THREAD_ID).keepOpen, true, "the mark stays");
    });
  });

  it("a thread of the PR's branch that T3 has archived is recorded as settled (the settle path's), one already settled is skipped, and nothing is unarchived", async () => {
    const r = makeRepos();
    let done = false;
    const { run } = fakeGh(() => prFields(r.head, done ? { state: "MERGED" } : {}), { onMerge: () => ((done = true), { code: 0 }) });
    const refused = rpcFailureError("orchestration.dispatchCommand", { cause: [{ _tag: "Fail", error: { _tag: "OrchestrationV2DispatchCommandError", message: `Thread ${THREAD_ID} is archived.` } }] }, { type: "thread.settle" });
    const threads = fakeThreads({
      [THREAD_ID]: { id: THREAD_ID, worktreePath: r.wt, branch: "feature", settled: false, archived: true, settleError: refused },
      [OTHER_THREAD_ID]: { id: OTHER_THREAD_ID, worktreePath: r.wt, branch: "feature", settled: true, archived: true },
    });
    await withHome(r.home, async () => {
      upsertThread({ bot: BOT,  threadId: THREAD_ID, backend: "t3", worktreePath: r.wt, branch: "feature" });
      upsertThread({ bot: BOT,  threadId: OTHER_THREAD_ID, backend: "t3", worktreePath: r.wt, branch: "feature" });
      const out = await runMerge({ bot: BOT, pr: 7, repoPath: r.app }, { ...quick, run, env: {}, cwd: r.root, ...threads });
      assert.deepEqual(out.settled, [THREAD_ID]);
      assert.equal(out.warnings?.length ?? 0, 0);
      const rec = getThread(THREAD_ID);
      assert.deepEqual([rec.state, rec.settledNote], ["settled", ARCHIVED_NOTE]);
    });
  });

  it("merges a PR its thread pushed under another branch name, and settles the threads on its local branch", async () => {
    const r = makeRepos();
    gitIn(r.wt, "push", "-q", "origin", "feature:renamed");
    let done = false;
    const pr = (o = {}) => prFields(r.head, { headRefName: "renamed", ...o });
    const { run, calls } = fakeGh(() => pr(done ? { state: "MERGED" } : {}), { onMerge: () => ((done = true), { code: 0 }) });
    const threads = fakeThreads({
      [THREAD_ID]: { id: THREAD_ID, worktreePath: r.wt, branch: "feature", settled: false },
      // Another checkout of the repository, logged on the local branch name.
      [OTHER_THREAD_ID]: { id: OTHER_THREAD_ID, worktreePath: r.app, branch: "feature", settled: false },
    });
    await withHome(r.home, async () => {
      upsertThread({ bot: BOT, threadId: THREAD_ID, backend: "t3", worktreePath: r.wt, branch: "feature" });
      upsertThread({ bot: BOT, threadId: OTHER_THREAD_ID, backend: "t3", worktreePath: r.app, branch: "feature" });
      const out = await runMerge({ bot: BOT, pr: 7, repoPath: r.app }, { ...quick, run, env: {}, cwd: r.root, ...threads });
      assert.equal(out.merged, true, JSON.stringify(out.gate.checks));
      assert.deepEqual([out.branch, out.localBranch], ["renamed", "feature"]);
      assert.deepEqual(calls.find((a) => a[1] === "merge"), ["pr", "merge", "7", "--merge", "--match-head-commit", r.head]);
      assert.deepEqual(new Set(out.settled), new Set([THREAD_ID, OTHER_THREAD_ID]));
    });
  });

  it("never settles a thread in another repository that has a branch of the same name", async () => {
    const r = makeRepos();
    const other = makeRepos();
    const merged = prFields(r.head, { state: "MERGED" });
    let done = false;
    const { run } = fakeGh(() => (done ? merged : prFields(r.head)), { onMerge: () => ((done = true), { code: 0 }) });
    const threads = fakeThreads({
      [THREAD_ID]: { id: THREAD_ID, worktreePath: other.wt, branch: "feature", settled: false },
      [OTHER_THREAD_ID]: { id: OTHER_THREAD_ID, worktreePath: r.wt, branch: "feature", settled: false },
    });
    await withHome(r.home, async () => {
      upsertThread({ bot: BOT,  threadId: THREAD_ID, backend: "t3", worktreePath: other.wt, branch: "feature" });
      upsertThread({ bot: BOT,  threadId: OTHER_THREAD_ID, backend: "t3", worktreePath: r.wt, branch: "feature" });
      const out = await runMerge({ bot: BOT, pr: 7, repoPath: r.app }, { ...quick, run, env: {}, cwd: r.root, ...threads });
      assert.deepEqual(out.settled, [OTHER_THREAD_ID]);
      assert.deepEqual(threads.settled, [OTHER_THREAD_ID]);
    });
  });

  it("settles a Claude Code session launched in the PR's checkout without a worktree of its own", async () => {
    const r = makeRepos();
    let done = false;
    const { run } = fakeGh(() => prFields(r.head, done ? { state: "MERGED" } : {}), { onMerge: () => ((done = true), { code: 0 }) });
    const threads = fakeThreads({ "claude-s1": { id: "claude-s1", worktreePath: r.wt, branch: "feature", settled: false } });
    await withHome(r.home, async () => {
      upsertThread({ bot: BOT,  threadId: "claude-s1", backend: "claude", workspace: "local" });
      const out = await runMerge({ bot: BOT, pr: 7, repoPath: r.app }, { ...quick, run, env: {}, cwd: r.root, ...threads });
      assert.deepEqual(out.settled, ["claude-s1"]);
    });
  });

  it("settles and syncs nothing when the PR can't be read again after gh accepted the merge", async () => {
    const r = makeRepos();
    let done = false;
    const gh = fakeGh(prFields(r.head), { onMerge: () => ((done = true), { code: 0 }) });
    const run = async (cmd, args, opts) => (done && cmd === "gh" && args[1] === "view" ? { code: 1, stdout: "", stderr: "HTTP 502", timedOut: false, ms: 1 } : gh.run(cmd, args, opts));
    const threads = fakeThreads({ [THREAD_ID]: { id: THREAD_ID, worktreePath: r.wt, branch: "feature", settled: false } });
    await withHome(r.home, async () => {
      upsertThread({ bot: BOT,  threadId: THREAD_ID, backend: "t3", worktreePath: r.wt, branch: "feature" });
      const out = await runMerge(
        { bot: BOT, pr: 7, repoPath: r.app, syncPaths: [r.app], restartWatcher: true },
        { ...quick, run, env: {}, cwd: r.root, ...threads, sync: async () => assert.fail("no sync"), restart: async () => assert.fail("no restart") },
      );
      assert.equal(out.merged, null);
      assert.deepEqual(threads.settled, []);
      assert.match(out.warnings[0], /could not be read again/);
    });
  });

  it("refuses when the gate fails, and never asks gh to merge", async () => {
    const r = makeRepos();
    writeFileSync(path.join(r.wt, "feature.txt"), "uncommitted\n");
    const { run, calls } = fakeGh(prFields(r.head));
    await withHome(r.home, async () => {
      const e = await refusal(() => runMerge({ bot: BOT, pr: 7, repoPath: r.app }, { ...quick, run, env: {}, cwd: r.root }));
      assert.equal(e.code, "gate-failed");
      assert.equal(e.details.gate.checks.find((c) => c.name === "clean").status, "fail");
      assert.equal(calls.some((a) => a[1] === "merge"), false);
    });
  });

  it("settles nothing and syncs nothing when gh only queued it", async () => {
    const r = makeRepos();
    const { run } = fakeGh(prFields(r.head));
    const threads = fakeThreads({ [THREAD_ID]: { id: THREAD_ID, worktreePath: r.wt, branch: "feature", settled: false } });
    await withHome(r.home, async () => {
      upsertThread({ bot: BOT,  threadId: THREAD_ID, backend: "t3", worktreePath: r.wt, branch: "feature" });
      const out = await runMerge({ bot: BOT, pr: 7, repoPath: r.app, syncPaths: [r.app] }, { ...quick, run, env: {}, cwd: r.root, ...threads, sync: async () => assert.fail("no sync") });
      assert.equal(out.merged, false);
      assert.deepEqual(threads.settled, []);
      assert.match(out.warnings[0], /queued/);
    });
  });
});

describe("merge never runs inside a dispatched thread", () => {
  it("knows a thread by the mark it sets, T3's or Claude Code's session id, or the working directory", async () => {
    const r = makeRepos();
    await withHome(r.home, async () => {
      upsertThread({ bot: BOT,  threadId: THREAD_ID, backend: "t3", worktreePath: path.join(r.root, "t3-wt"), branch: "b" });
      recordSession({ bot: BOT, backend: "claude", threadId: "claude-s1", sessionId: "s1", worktree: path.join(r.root, "cc-wt"), state: "idle" });
      mkdirSync(path.join(r.root, "t3-wt", "src"), { recursive: true });
      const outside = r.root;
      assert.equal(insideThread({ env: {}, cwd: outside }), null);
      assert.match(insideThread({ env: { GROKBOT_DISPATCHER_THREAD: "claude" }, cwd: outside }), /GROKBOT_DISPATCHER_THREAD/);
      assert.match(insideThread({ env: { T3CODE_THREAD_ID: THREAD_ID }, cwd: outside }), /T3 thread/);
      assert.equal(insideThread({ env: { T3CODE_THREAD_ID: OTHER_THREAD_ID }, cwd: outside }), null, "a T3 thread no bot dispatched");
      assert.match(insideThread({ env: { CLAUDE_CODE_SESSION_ID: "s1" }, cwd: outside }), /Claude Code session/);
      assert.match(insideThread({ env: {}, cwd: path.join(r.root, "t3-wt", "src") }), /worktree/);
      assert.match(insideThread({ env: {}, cwd: r.wt }), /bot worktree \(app-wt-CoreBot-1\)/, "named like a bot's, next to its repository");
      assert.equal(insideThread({ env: {}, cwd: r.app }), null);
    });
  });

  it("a session's folder counts only while the session may still run there", async () => {
    const r = makeRepos();
    await withHome(r.home, async () => {
      recordSession({ bot: BOT, backend: "claude", threadId: "claude-s2", sessionId: "s2", worktree: r.app, state: "idle" });
      assert.match(insideThread({ env: {}, cwd: r.app }), /claude-s2/);
      recordSession({ bot: BOT, backend: "claude", threadId: "claude-s2", sessionId: "s2", worktree: r.app, state: "stopped" });
      assert.equal(insideThread({ env: {}, cwd: r.app }), null, "a stopped session runs nothing there: the lead bot may merge from the main checkout");
    });
  });

  it("a settled thread no longer owns its worktree, nor does a bot worktree every logged thread let go of count by name", async () => {
    const r = makeRepos();
    await withHome(r.home, async () => {
      upsertThread({ bot: BOT, threadId: THREAD_ID, backend: "t3", worktreePath: r.wt, branch: "feature" });
      assert.match(insideThread({ env: {}, cwd: r.wt }), new RegExp(`thread ${THREAD_ID}'s worktree`));
      settleThreads([{ threadId: THREAD_ID }]);
      assert.equal(insideThread({ env: {}, cwd: r.wt }), null);
      await assertNotInThread({ env: {}, cwd: r.wt }, { openThreadWorker: async () => assert.fail("a Settled record needs no backend") });
      // A newer Active thread on the same worktree owns it again.
      upsertThread({ bot: BOT, threadId: OTHER_THREAD_ID, backend: "t3", worktreePath: r.wt, branch: "feature" });
      assert.match(insideThread({ env: {}, cwd: r.wt }), new RegExp(`thread ${OTHER_THREAD_ID}'s worktree`));
      // Settled or not, a thread's own marks still say this runs in it.
      assert.match(insideThread({ env: { T3CODE_THREAD_ID: THREAD_ID }, cwd: r.root }), /T3 thread/);
    });
  });

  it("a CLI session settled in its registry lets go of its worktree at once, but not while its turn runs or an approval waits", async () => {
    const r = makeRepos();
    await withHome(r.home, async () => {
      // Its store record stays Active until the watcher moves it; the registry's settled mark is enough.
      upsertThread({ bot: BOT, threadId: "claude-s3", backend: "claude", worktreePath: r.wt, branch: "feature" });
      recordSession({ bot: BOT, backend: "claude", threadId: "claude-s3", sessionId: "s3", worktree: r.wt, state: "idle" });
      assert.match(insideThread({ env: {}, cwd: r.wt }), /claude-s3/);
      markSession("claude-s3", "settledAt", true);
      assert.equal(insideThread({ env: {}, cwd: r.wt }), null, "settled and idle: released, the bot worktree's name doesn't count either");
      for (const state of ["busy", "waiting-approval"]) {
        recordSession({ bot: BOT, backend: "claude", threadId: "claude-s3", sessionId: "s3", worktree: r.wt, state });
        assert.match(insideThread({ env: {}, cwd: r.wt }), /claude-s3/, state);
      }
      // Settled in the store too, but still running there.
      settleThreads([{ threadId: "claude-s3" }]);
      assert.match(insideThread({ env: {}, cwd: r.wt }), /claude-s3's worktree/);
    });
  });

  it("an Active T3 thread T3 already archived, settled or deleted lets go of its worktree; one T3 can't be asked about holds", async () => {
    const r = makeRepos();
    const ask = (summary) => ({
      openThreadWorker: async (threadId) => ({ threadId, worker: { connect: async () => {}, threads: { get: async () => (summary instanceof Error ? Promise.reject(summary) : summary) } } }),
    });
    await withHome(r.home, async () => {
      upsertThread({ bot: BOT, threadId: THREAD_ID, backend: "t3", worktreePath: r.wt, branch: "feature" });
      const where = { env: {}, cwd: path.join(r.wt) };
      for (const summary of [{ id: THREAD_ID, archived: true, holdsWorktree: false }, { id: THREAD_ID, settled: true, holdsWorktree: false }, null]) {
        await assertNotInThread(where, ask(summary));
      }
      const refusals = [
        { id: THREAD_ID, settled: false, archived: false, holdsWorktree: true },
        // A stale settled mark with a run going: T3's own verdict says it still holds the worktree.
        { id: THREAD_ID, settled: true, archived: false, holdsWorktree: true },
        // A backend that says nothing about it.
        { id: THREAD_ID, settled: true },
        new Error("T3 unreachable"),
      ];
      for (const summary of refusals) {
        const e = await refusal(() => assertNotInThread(where, ask(summary)));
        assert.equal(e.code, "merge-in-thread");
      }
      assert.equal(getThread(THREAD_ID).state, "active", "only judged, never settled or changed");
    });
  });

  it("refuses before the gate or gh run", async () => {
    const r = makeRepos();
    const { run, calls } = fakeGh(prFields(r.head));
    await withHome(r.home, async () => {
      const e = await refusal(() => runMerge({ bot: BOT, pr: 7, repoPath: r.app }, { ...quick, run, env: {}, cwd: r.wt }));
      assert.equal(e.code, "merge-in-thread");
      assert.equal(calls.length, 0);
    });
  });

  it("the CLI says so with its code, and changes nothing", () => {
    const r = makeRepos();
    const env = cliEnv(r.home, { GROKBOT_DISPATCHER_THREAD: "claude", PATH: process.env.PATH });
    const res = spawnSync(process.execPath, [BIN, "merge", "--bot", BOT_ID, "--pr", "7", "--repo-path", r.app], { cwd: r.root, env, encoding: "utf8" });
    const out = JSON.parse(res.stdout);
    assert.equal(res.status, 1);
    assert.deepEqual([out.ok, out.code], [false, "merge-in-thread"]);
  });

  it("the CLI checks its arguments", () => {
    const r = makeRepos();
    const env = cliEnv(r.home);
    const bad = (args) => JSON.parse(spawnSync(process.execPath, [BIN, ...args], { cwd: r.root, env, encoding: "utf8" }).stdout).error;
    assert.match(bad(["gate"]), /gate requires --pr <number>/);
    assert.match(bad(["merge", "--bot", BOT_ID, "--pr", "7", "--method", "octopus"]), /--method is one of merge, squash, rebase/);
    assert.match(bad(["sync"]), /sync requires --repo-path/);
  });
});

describe("merge: the merge method", () => {
  /** A merge of PR 7 that lands; `opts` go to fakeGh, `merge` to runMerge. Returns its answer and the gh calls. */
  async function mergeWith({ allowed, method, setting } = {}) {
    const r = makeRepos();
    let done = false;
    const { run, calls } = fakeGh(() => prFields(r.head, done ? { state: "MERGED" } : {}), { allowed, onMerge: () => ((done = true), { code: 0 }) });
    return withHome(r.home, async () => {
      if (setting) setMergeMethod(setting);
      try {
        const out = await runMerge({ bot: BOT, pr: 7, repoPath: r.app, ...(method ? { method } : {}) }, { ...quick, run, env: {}, cwd: r.root, ...fakeThreads({}) });
        return { out, calls, head: r.head };
      } catch (e) {
        return { error: e, calls, head: r.head };
      }
    });
  }
  const mergeCall = (calls) => calls.find((a) => a[0] === "pr" && a[1] === "merge");

  it("is --method, else settings.json's mergeMethod, else a merge commit", async () => {
    assert.deepEqual(resolveMergeMethod(undefined, {}), { method: "merge", source: "default" });
    assert.deepEqual(resolveMergeMethod(undefined, { mergeMethod: "squash" }), { method: "squash", source: "config" });
    assert.deepEqual(resolveMergeMethod("rebase", { mergeMethod: "squash" }), { method: "rebase", source: "flag" });
    assert.deepEqual(resolveMergeMethod(undefined, { mergeMethod: "octopus" }), { method: "merge", source: "default" }, "a setting that isn't a method is no setting");
    assert.throws(() => resolveMergeMethod("octopus", {}), /--method is one of merge, squash, rebase/);

    const fromConfig = await mergeWith({ setting: "squash" });
    assert.deepEqual(mergeCall(fromConfig.calls), ["pr", "merge", "7", "--squash", "--match-head-commit", fromConfig.head]);
    assert.equal(fromConfig.out.methodSource, "config");
    const fromFlag = await mergeWith({ setting: "squash", method: "rebase" });
    assert.deepEqual(mergeCall(fromFlag.calls), ["pr", "merge", "7", "--rebase", "--match-head-commit", fromFlag.head], "the flag wins, at the gated head");
    assert.deepEqual([fromFlag.out.method, fromFlag.out.methodSource], ["rebase", "flag"]);
  });

  it("one the repository turned off is refused before the gate, naming the ones it allows, and never swapped", async () => {
    const { error, calls } = await mergeWith({ allowed: ["squash", "rebase"] });
    assert.equal(error.code, "merge-method-not-allowed");
    assert.match(error.message, /doesn't allow merge merges \(the default\); it allows squash, rebase\. Pass --method squash/);
    assert.deepEqual(error.details, { method: "merge", methodSource: "default", allowedMethods: ["squash", "rebase"] });
    assert.equal(mergeCall(calls), undefined, "not merged, by another method or any");
    assert.equal(calls.some((a) => a[0] === "pr" && a[1] === "view"), false, "the gate didn't run");

    const configured = await mergeWith({ allowed: ["merge"], setting: "rebase" });
    assert.match(configured.error.message, /\(settings\.json's mergeMethod\); it allows merge\./);
    const none = await mergeWith({ allowed: [], method: "squash" });
    assert.match(none.error.message, /allows no merge method/);
  });

  it("when gh can't say what the repository allows, gh pr merge decides, and the answer says so", async () => {
    const { out, calls } = await mergeWith({ allowed: null, method: "squash" });
    assert.equal(out.merged, true);
    assert.equal(mergeCall(calls)[3], "--squash");
    assert.ok(out.warnings.some((w) => /could not read which merge methods/.test(w)));
  });
});
