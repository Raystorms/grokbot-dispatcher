import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  isThreadBlockingWorktreeReuse,
  resolveBusyWorktreePaths,
  worktreeHoldVerdict,
  worktreeHolders,
} from "../lib/backend/t3/worktree-busy.js";
import { normalizePathNative } from "../lib/fs-paths.js";
import { markWorkerCheckout, recordWorkerCheckout } from "../lib/state/worker-checkouts.js";
import { threadSummary } from "../lib/backend/t3/backend.js";
import { ARCHIVED_NOTE, DELETED_NOTE, settleThreads, upsertThread } from "../lib/state/thread-store.js";

/** The bot's threads (the bot is the file name's `<bot>.threads.json` part) into the thread store in the file's folder. */
function writeThreadLog(file, threads) {
  const dir = join(file, "..");
  mkdirSync(dir, { recursive: true });
  const bot = basename(file).slice(0, -".threads.json".length);
  for (const rec of threads) upsertThread({ ...rec, bot }, { dir });
}

describe("worktree busy resolution", () => {
  it("keeps aliases of held paths and project roots out of released paths, resolving afresh each time", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "gd-busy-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const root = join(dir, "real");
    const alias = join(dir, "alias");
    mkdirSync(root);
    symlinkSync(root, alias, "junction");
    const settled = ["held", "project", "free"].map((name) => ({
      id: name, worktreePath: join(alias, name), settledAt: "2024-01-01T00:00:00Z",
    }));
    const shell = {
      threads: [...settled, { id: "other", worktreePath: join(root, "held"), status: "running" }],
      projects: [{ workspaceRoot: join(root, "project") }],
    };
    const read = () => resolveBusyWorktreePaths("CoreBot", { dir, token: "tok", shell });
    assert.deepEqual([...(await read()).releasedPaths], [join(alias, "free")]);
    rmSync(alias);
    mkdirSync(alias);
    assert.equal((await read()).releasedPaths.size, 3);
  });

  it("a worktree this bot logged a thread on another backend for stays held: T3 can't tell whether it is settled", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gd-busy-"));
    const logFile = join(dir, "grok.threads.json");
    writeThreadLog(logFile, [
      { threadId: "th_t3", worktreePath: "C:\\dev\\myrepo-wt-grok-1", projectId: "p", createdAt: "2020-01-01T00:00:00.000Z" },
      { threadId: "claude-sess_1", backend: "claude", worktreePath: "C:\\dev\\myrepo-wt-grok-2", createdAt: "2020-01-01T00:00:00.000Z" },
    ]);
    const { heldPaths, threadsChecked, pathReasons } = await resolveBusyWorktreePaths("grok", {
      token: "tok",
      dir,
      claimsFile: join(dir, "grok.worktree-claims.json"),
      // Neither is in T3's shell: the T3 one was deleted (frees its worktree), the other is not T3's at all.
      getShellSnapshot: async () => ({ threads: [], archivedThreads: [] }),
    });
    assert.deepEqual([...heldPaths], [normalizePathNative("C:\\dev\\myrepo-wt-grok-2")]);
    assert.equal(threadsChecked, true);
    assert.match(pathReasons.get(normalizePathNative("C:\\dev\\myrepo-wt-grok-2")), /logged claude thread claude-sess_1/);
  });

  it("a Settled record holds no worktree: not another backend's, nor a T3 one when T3 can't be asked", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gd-busy-"));
    const logFile = join(dir, "grok.threads.json");
    writeThreadLog(logFile, [
      { threadId: "th_done", worktreePath: "C:\\dev\\myrepo-wt-grok-1", projectId: "p", createdAt: "2020-01-01T00:00:00.000Z" },
      { threadId: "claude-sess_done", backend: "claude", worktreePath: "C:\\dev\\myrepo-wt-grok-2", createdAt: "2020-01-01T00:00:00.000Z" },
      { threadId: "th_live", worktreePath: "C:\\dev\\myrepo-wt-grok-3", projectId: "p", createdAt: "2020-01-01T00:00:00.000Z" },
    ]);
    settleThreads([{ threadId: "th_done" }, { threadId: "claude-sess_done", note: DELETED_NOTE }], { dir });
    const deps = { dir, claimsFile: join(dir, "grok.worktree-claims.json") };
    const noToken = await resolveBusyWorktreePaths("grok", deps);
    assert.deepEqual([...noToken.heldPaths], [normalizePathNative("C:\\dev\\myrepo-wt-grok-3")], "only the Active T3 thread, unasked");
    const unreachable = await resolveBusyWorktreePaths("grok", { ...deps, token: "tok", getShellSnapshot: async () => { throw new Error("network down"); } });
    assert.deepEqual([...unreachable.heldPaths], [normalizePathNative("C:\\dev\\myrepo-wt-grok-3")]);
    const asked = await resolveBusyWorktreePaths("grok", { ...deps, token: "tok", getShellSnapshot: async () => ({ threads: [], archivedThreads: [] }) });
    assert.deepEqual([...asked.heldPaths], []);
    assert.equal(asked.releasedPaths.has(normalizePathNative("C:\\dev\\myrepo-wt-grok-2")), false, "released for reuse, never its leftovers discarded");
  });

  it("a second checkout a thread asked for stays its own until it is settled, though silent for days", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gd-busy-"));
    const at = (n) => join(dir, `myrepo-wt-grok-${n}`);
    const old = { dir, nowMs: Date.now() - 3 * 24 * 60 * 60_000 };
    recordWorkerCheckout({ path: at(1), repo: dir, branch: "a", bot: "grok", threadId: "th_open" }, old);
    recordWorkerCheckout({ path: at(2), repo: dir, branch: "b", bot: "grok", threadId: "th_settled" }, old);
    recordWorkerCheckout({ path: at(3), repo: dir, branch: "c", bot: "grok", threadId: "th_open", ticket: "w00000001" }, old);
    const deps = { dir, claimsFile: join(dir, "grok.worktree-claims.json") };
    const shell = { threads: [{ id: "th_open", status: "idle" }, { id: "th_settled", status: "idle", settledAt: "2020-01-01T00:00:00.000Z" }], archivedThreads: [] };
    const asked = await resolveBusyWorktreePaths("grok", { ...deps, token: "tok", getShellSnapshot: async () => shell });
    assert.deepEqual([...asked.heldPaths], [normalizePathNative(at(1))]);
    for (const unasked of [deps, { ...deps, token: "tok", getShellSnapshot: async () => { throw new Error("network down"); } }]) {
      assert.deepEqual([...(await resolveBusyWorktreePaths("grok", unasked)).heldPaths], [at(1), at(2)].map(normalizePathNative), "neither can be shown settled");
    }
  });

  it("what a worker left uncommitted in a settled thread's worktree is never for a launch to discard", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gd-busy-"));
    const wt = join(dir, "myrepo-wt-grok-1");
    execFileSync("git", ["init", "-q", wt]);
    const shell = { threads: [{ id: "th_done", worktreePath: wt, status: "idle", settledAt: "2020-01-01T00:00:00.000Z" }], archivedThreads: [] };
    const released = async () => [...(await resolveBusyWorktreePaths("grok", { dir, claimsFile: join(dir, "c.json"), token: "tok", getShellSnapshot: async () => shell })).releasedPaths];
    writeFileSync(join(wt, "draft.txt"), "not committed\n");
    assert.deepEqual(await released(), [normalizePathNative(wt)], "the settled thread's own leftovers");
    recordWorkerCheckout({ path: wt, repo: dir, branch: "a", bot: "grok", ticket: "w00000001" }, { dir });
    markWorkerCheckout(() => true, { done: true }, { dir });
    assert.deepEqual(await released(), []);
    rmSync(join(wt, "draft.txt"));
    assert.deepEqual(await released(), [normalizePathNative(wt)], "a clean one is as free as before");
  });

  it("when T3 can't be asked, only Active logged threads hold a checkout (worktreeHolders)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gd-busy-"));
    const wt = join(dir, "myrepo-wt-grok-1");
    writeThreadLog(join(dir, "grok.threads.json"), [
      { threadId: "th_done", worktreePath: wt, projectId: "p", createdAt: "2020-01-01T00:00:00.000Z" },
      { threadId: "th_live", worktreePath: wt, projectId: "p", createdAt: "2020-01-02T00:00:00.000Z" },
    ]);
    settleThreads([{ threadId: "th_done", note: ARCHIVED_NOTE }], { dir });
    const out = await worktreeHolders(null, wt, { dir, serverState: async () => "running" });
    assert.deepEqual(out.holders.map((h) => h.threadId), ["th_live"]);
  });

  it("a T3 thread's summary says it holds its worktree while a run goes or a request waits, settled or not", () => {
    const at = "2026-01-01T00:00:00.000Z";
    assert.equal(threadSummary({ id: "th_1", settledAt: at, status: "idle" }).holdsWorktree, false);
    assert.equal(threadSummary({ id: "th_1", archivedAt: at, status: "idle" }).holdsWorktree, false);
    assert.equal(threadSummary({ id: "th_1", settledAt: at, status: "running", activeRunId: "run_1" }).holdsWorktree, true);
    assert.equal(threadSummary({ id: "th_1", settledAt: at, pendingRuntimeRequest: { id: "rq_1", kind: "approval" } }).holdsWorktree, true);
    assert.equal(threadSummary({ id: "th_1", status: "idle" }).holdsWorktree, true, "not settled");
  });

  it("treats idle shell thread as not busy", () => {
    const verdict = isThreadBlockingWorktreeReuse({
      shellThread: { id: "th_1", status: "idle" },
      detail: { projection: { runs: [], runtimeRequests: [], messages: [] } },
    });
    assert.equal(verdict.busy, false);
  });

  it("treats active run as busy", () => {
    const verdict = isThreadBlockingWorktreeReuse({
      shellThread: { id: "th_1", status: "active" },
      detail: {
        projection: {
          runs: [{ id: "run-1", status: "running", providerThreadId: "pt-1" }],
          runtimeRequests: [],
          messages: [],
        },
      },
    });
    assert.equal(verdict.busy, true);
  });

  it("does not mark worktree busy for settled logged thread (mixed slashes)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gd-busy-"));
    const logFile = join(dir, "appbot.threads.json");
    writeThreadLog(logFile, [
      {
        threadId: "th_old",
        worktreePath: "D:/Projects/sample-app-wt-appbot-1",
        projectId: "p1",
        instanceId: "i",
        model: "m",
        title: "t",
        createdAt: "2020-01-01T00:00:00.000Z",
      },
    ]);

    const { busyPaths, t3Reachable } = await resolveBusyWorktreePaths("appbot", {
      token: "tok",
      dir,
      claimsFile: join(dir, "appbot.worktree-claims.json"),
      getShellSnapshot: async () => ({
        threads: [{ id: "th_old", status: "completed", settledAt: "2026-10-01T00:00:00.000Z", settledOverride: "settled" }],
      }),
      getThreadSnapshot: async () => {
        throw new Error("should not fetch settled thread");
      },
    });
    assert.equal(t3Reachable, true);
    assert.equal(busyPaths.size, 0);
  });

  it("marks worktree busy when thread is running", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gd-busy-"));
    const logFile = join(dir, "grok.threads.json");
    writeThreadLog(logFile, [
      {
        threadId: "th_live",
        worktreePath: "C:\\dev\\myrepo-wt-grok-1",
        projectId: "p1",
        instanceId: "i",
        model: "m",
        title: "t",
        createdAt: "2020-01-01T00:00:00.000Z",
      },
    ]);

    const { busyPaths } = await resolveBusyWorktreePaths("grok", {
      token: "tok",
      dir,
      claimsFile: join(dir, "grok.worktree-claims.json"),
      getShellSnapshot: async () => ({
        threads: [{ id: "th_live", status: "active" }],
      }),
      getThreadSnapshot: async () => ({
        projection: {
          runs: [{ id: "run-1", status: "running", providerThreadId: "pt-1" }],
          runtimeRequests: [],
          messages: [],
        },
      }),
    });
    assert.equal(busyPaths.size, 1);
    assert.ok(busyPaths.has("C:\\dev\\myrepo-wt-grok-1"));
  });

  it("keeps worktree busy when T3 shell is unreachable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gd-busy-"));
    const logFile = join(dir, "grok.threads.json");
    writeThreadLog(logFile, [
      {
        threadId: "th_live",
        worktreePath: "C:\\dev\\myrepo-wt-grok-1",
        projectId: "p1",
        instanceId: "i",
        model: "m",
        title: "t",
        createdAt: "2020-01-01T00:00:00.000Z",
      },
    ]);

    const { busyPaths, t3Reachable, warning } = await resolveBusyWorktreePaths("grok", {
      token: "tok",
      dir,
      claimsFile: join(dir, "grok.worktree-claims.json"),
      getShellSnapshot: async () => {
        throw new Error("network down");
      },
    });
    assert.equal(t3Reachable, false);
    assert.match(warning, /unreachable|network/i);
    assert.equal(busyPaths.size, 1);
  });

  it("an idle thread that is not settled keeps its worktree", () => {
    const v = worktreeHoldVerdict({ id: "th", status: "completed", settledAt: null, settledOverride: null, archivedAt: null });
    assert.equal(v.holds, true);
    assert.match(v.reason, /not settled/);
  });

  it("settled, archived and deleted threads release the worktree", () => {
    assert.equal(worktreeHoldVerdict({ id: "a", status: "completed", settledAt: "2026-10-01T00:00:00Z" }).holds, false);
    assert.equal(worktreeHoldVerdict({ id: "b", status: "idle", settledOverride: "settled", settledAt: null }).holds, false);
    assert.equal(worktreeHoldVerdict({ id: "c", status: "completed", archivedAt: "2026-10-01T00:00:00Z" }).holds, false);
    assert.equal(worktreeHoldVerdict({ id: "d", status: "completed", deletedAt: "2026-10-01T00:00:00Z" }).holds, false);
  });

  it("a subagent thread lets go when its root thread is settled or archived, unless it runs or waits", () => {
    const sub = (over = {}) => ({ id: "th_sub", status: "idle", settledAt: null, lineage: { relationshipToParent: "subagent", parentThreadId: "th_root", rootThreadId: "th_root" }, ...over });
    const byId = (root) => new Map(root ? [["th_root", { id: "th_root", status: "completed", ...root }]] : []);
    assert.equal(worktreeHoldVerdict(sub(), byId({ settledAt: "2026-10-01T00:00:00Z" })).holds, false);
    assert.equal(worktreeHoldVerdict(sub(), byId({ archivedAt: "2026-10-01T00:00:00Z" })).holds, false);
    // A root missing from the snapshot: let go, but not shown to be done with.
    const { holds, uncertain } = worktreeHoldVerdict(sub(), byId(null));
    assert.deepEqual({ holds, uncertain }, { holds: false, uncertain: true });
    // The root still holds, or the subagent is busy itself: it keeps the worktree.
    assert.equal(worktreeHoldVerdict(sub(), byId({ settledAt: null })).holds, true);
    assert.equal(worktreeHoldVerdict(sub({ status: "running", activeRunId: "run_1" }), byId({ settledAt: "x" })).holds, true);
    assert.equal(worktreeHoldVerdict(sub({ pendingRuntimeRequest: { id: "r", kind: "approval" } }), byId({ settledAt: "x" })).holds, true);
    // Not a subagent, or no thread list to look the root up in: judged on its own.
    assert.equal(worktreeHoldVerdict(sub({ lineage: { relationshipToParent: "fork", rootThreadId: "th_root" } }), byId({ settledAt: "x" })).holds, true);
    assert.equal(worktreeHoldVerdict(sub()).holds, true);
  });

  it("an unsettled-by-user thread (settledOverride active) keeps the worktree", () => {
    assert.equal(worktreeHoldVerdict({ id: "e", status: "completed", settledOverride: "active", settledAt: null }).holds, true);
  });

  it("a settled thread still waiting on a question or running keeps the worktree", () => {
    assert.equal(
      worktreeHoldVerdict({ id: "f", status: "completed", settledAt: "x", pendingRuntimeRequest: { id: "r", kind: "user_input" } }).holds,
      true,
    );
    assert.equal(worktreeHoldVerdict({ id: "g", status: "running", activeRunId: "run", settledAt: "x" }).holds, true);
  });

  it("any thread pointing at the worktree counts, not only the bot's logged ones", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gd-busy-"));
    const { busyPaths, pathReasons } = await resolveBusyWorktreePaths("grok", {
      token: "tok",
      dir,
      claimsFile: join(dir, "grok.worktree-claims.json"),
      shell: {
        threads: [
          { id: "user_thread", status: "completed", worktreePath: "C:/dev/repo-wt-grok-1", settledAt: null },
          { id: "settled_one", status: "completed", worktreePath: "C:\\dev\\repo-wt-grok-2", settledAt: "2026-10-01T00:00:00Z" },
        ],
        archivedThreads: [{ id: "old", status: "completed", worktreePath: "C:\\dev\\repo-wt-grok-3", archivedAt: "2026-10-01T00:00:00Z" }],
      },
    });
    assert.deepEqual([...busyPaths], [normalizePathNative("C:/dev/repo-wt-grok-1")]);
    assert.match([...pathReasons.values()][0], /user_thread is not settled/);
  });

  it("a logged thread missing from the shell (deleted) releases its worktree", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gd-busy-"));
    const logFile = join(dir, "grok.threads.json");
    writeThreadLog(logFile, [{ threadId: "gone", worktreePath: "C:\\dev\\repo-wt-grok-1" }]);
    const { busyPaths } = await resolveBusyWorktreePaths("grok", {
      token: "tok",
      dir,
      claimsFile: join(dir, "grok.worktree-claims.json"),
      shell: { threads: [], archivedThreads: [] },
    });
    assert.equal(busyPaths.size, 0);
  });

  it("re-throws a t3-auth error from getShellSnapshot so worktree returns auth-required", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gd-busy-"));
    const authErr = new Error("T3 rejected the request");
    authErr.code = "t3-auth";
    await assert.rejects(
      resolveBusyWorktreePaths("CoreBot", {
        token: "tok",
        dir,
        claimsFile: join(dir, "CoreBot.worktree-claims.json"),
        getShellSnapshot: async () => { throw authErr; },
      }),
      (e) => e.code === "t3-auth",
    );
  });

  it("treats other getShellSnapshot errors as T3 unreachable (not re-thrown)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gd-busy-"));
    const { t3Reachable, warning } = await resolveBusyWorktreePaths("CoreBot", {
      token: "tok",
      dir,
      claimsFile: join(dir, "CoreBot.worktree-claims.json"),
      getShellSnapshot: async () => { throw new Error("connection refused"); },
    });
    assert.equal(t3Reachable, false);
    assert.match(warning, /Could not reach T3/);
  });
});
