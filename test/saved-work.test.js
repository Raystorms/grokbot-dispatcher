// Unfinished work kept as a git ref before a thread or worker is stopped or replaced (lib/worktree/saved-work.js), against
// real repositories: what is saved, that saving changes nothing in the checkout, and that another checkout can take it.
import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { withSavedWork } from "../lib/cli/launch/saved-work-note.js";
import { stage } from "../lib/cli/launch/stages/saved-work.js";
import { upsertThread } from "../lib/state/thread-store.js";
import { createWorkSaver, stoppedShort, UNREACHABLE_SAVE_MS } from "../lib/watcher/work-saver.js";
import { saveLeftovers } from "../lib/worktree/leftovers.js";
import { listSavedWork, openSavedWork, saveWork } from "../lib/worktree/saved-work.js";
import { saveThreadWork } from "../lib/worktree/thread-work.js";
import { runCli, withHome } from "./cli-env.js";
import { BOT_ID } from "./fixtures.js";
import { removeAtEnd } from "./helpers/temp.js";
import { commitFile, gitIn, makeRepos } from "./repo-helpers.js";

const put = (dir, file, text) => writeFileSync(path.join(dir, file), text);
const text = (dir, file) => readFileSync(path.join(dir, file), "utf8");
/** All that a save must leave as it is. */
const stateOf = (dir) => [gitIn(dir, "status", "--porcelain=v2", "--branch"), gitIn(dir, "ls-files", "-s"), gitIn(dir, "rev-parse", "HEAD"), gitIn(dir, "for-each-ref", "refs/heads", "refs/tags"), gitIn(dir, "rev-list", "--all")];

describe("saved work", () => {
  let r;
  beforeEach(() => {
    r = makeRepos();
    removeAtEnd(r.root);
    commitFile(r.wt, "gone.txt", "old\n");
  });

  /** Edits of every sort in the worktree: changed, staged, new and deleted files, and an ignored one. */
  function edit() {
    put(r.wt, "feature.txt", "feature, edited\n");
    put(r.wt, "staged.txt", "staged\n");
    gitIn(r.wt, "add", "staged.txt");
    put(r.wt, "new file ü.txt", "new\n");
    put(r.wt, "ignored.txt", "secret\n");
    rmSync(path.join(r.wt, "gone.txt"));
  }

  it("holds edits, new and deleted files, and leaves the checkout, its index and branch as they were", async () => {
    edit();
    const before = stateOf(r.wt);
    const saved = await saveWork(r.wt, { reason: "stop", threadId: "th_1" });
    assert.deepEqual(stateOf(r.wt), before);
    assert.match(saved.ref, /^refs\/grokbot-dispatcher\/saved\/\d{8}T\d{6}Z?-[0-9a-f]{8}$/);
    const files = gitIn(r.app, "-c", "core.quotePath=false", "ls-tree", "-r", "--name-only", `${saved.ref}/work`).split("\n");
    assert.deepEqual(files, [".gitignore", "feature.txt", "new file ü.txt", "package.json", "staged.txt"]);
    assert.equal(gitIn(r.app, "cat-file", "-p", `${saved.ref}/work:feature.txt`), "feature, edited");
    assert.deepEqual([saved.branch, saved.threadId, saved.reason], ["feature", "th_1", "stop"]);
  });

  it("is taken into another checkout by its command, uncommitted", async () => {
    edit();
    const head = gitIn(r.wt, "rev-parse", "HEAD");
    await saveWork(r.wt, { reason: "stop" });
    const other = path.join(r.root, "other");
    gitIn(r.app, "worktree", "add", "-q", "-b", "again", other, "feature");
    const { take, files } = await openSavedWork(other, { branch: "feature" });
    assert.equal(files, 4);
    execSync(take, { cwd: other, stdio: "ignore" });
    assert.deepEqual([text(other, "feature.txt"), text(other, "staged.txt"), text(other, "new file ü.txt"), existsSync(path.join(other, "gone.txt"))], ["feature, edited\n", "staged\n", "new\n", false]);
    assert.equal(gitIn(other, "rev-parse", "HEAD"), head, "nothing was committed");
  });

  it("is made once for the same work, and not at all when all is committed on a branch", async () => {
    assert.equal(await saveWork(r.wt, { reason: "stop" }), null);
    edit();
    const one = await saveWork(r.wt, { reason: "stop" });
    assert.equal((await saveWork(r.wt, { reason: "paused" })).ref, one.ref);
    put(r.wt, "feature.txt", "more\n");
    assert.notEqual((await saveWork(r.wt, { reason: "stop" })).ref, one.ref);
    assert.equal((await listSavedWork(r.app)).length, 2);
  });

  it("keeps commits no branch has (a detached HEAD)", async () => {
    gitIn(r.wt, "checkout", "-q", "--detach");
    const sha = commitFile(r.wt, "c.txt", "only here\n");
    const saved = await saveWork(r.wt, { reason: "stop" });
    assert.equal(gitIn(r.app, "rev-parse", `${saved.ref}/base`), sha);
  });

  it("is saved where git-lfs isn't installed though the repository requires it", async () => {
    commitFile(r.wt, ".gitattributes", "*.bin filter=lfs diff=lfs merge=lfs -text\n");
    for (const [k, v] of [["clean", "no-such-git-lfs clean"], ["smudge", "no-such-git-lfs smudge"], ["process", "no-such-git-lfs process"], ["required", "true"]]) gitIn(r.app, "config", `filter.lfs.${k}`, v);
    put(r.wt, "art.bin", "asset\n");
    const saved = await saveWork(r.wt, { reason: "stop" });
    assert.equal(gitIn(r.app, "cat-file", "-p", `${saved.ref}/work:art.bin`), "asset");
  });

  it("is no longer offered once the branch went on, the checkout has edits, or has the work", async () => {
    edit();
    await saveWork(r.wt, { reason: "stop" });
    assert.equal(await openSavedWork(r.wt, { branch: "feature" }), null, "its own checkout still has the edits");
    gitIn(r.wt, "add", "--all");
    gitIn(r.wt, "commit", "-q", "-m", "finish it");
    assert.equal(await openSavedWork(r.wt, { branch: "feature" }), null);
    commitFile(r.wt, "feature.txt", "something else\n");
    assert.equal(await openSavedWork(r.wt, { branch: "feature" }), null);
    assert.equal(await openSavedWork(r.wt, { branch: "other" }), null);
  });

  it("is still offered when the branch was only brought forward to its base", async () => {
    edit();
    await saveWork(r.wt, { reason: "stop" });
    const other = path.join(r.root, "other");
    gitIn(r.app, "worktree", "add", "-q", "--detach", other, "feature");
    const sha = commitFile(other, "released.txt", "1\n", { push: "HEAD:refs/heads/release" });
    gitIn(r.app, "update-ref", "refs/remotes/origin/release", sha);
    gitIn(r.app, "update-ref", "refs/heads/feature", sha);
    assert.equal(await openSavedWork(other, { branch: "feature" }), null);
    assert.ok((await openSavedWork(other, { branch: "feature", onto: "origin/release" })).take);
  });

  it("is told to the next thread on the branch, and to one that follows the thread", async () => {
    edit();
    await saveWork(r.wt, { reason: "stop", threadId: "th_1" });
    const other = path.join(r.root, "other");
    gitIn(r.app, "worktree", "add", "-q", "-b", "again", other, "feature");
    const worktreeInfo = { path: other, branch: "again" };
    assert.equal(await stage.run({ worktreeInfo }), null, "another task");
    const { savedWork } = await stage.run({ worktreeInfo, next: { threadId: "th_1" } });
    assert.equal(savedWork.threadId, "th_1");
    const prompt = withSavedWork("Fix it.", savedWork);
    assert.ok(prompt.startsWith("Fix it.\n") && prompt.includes(savedWork.take));
    assert.equal(withSavedWork("Fix it.", undefined), "Fix it.");
  });

  it("comes from a thread's worktree, and a save that fails is a warning, never an error", async () => {
    edit();
    await withHome(r.home, async () => {
      upsertThread({ bot: BOT_ID, threadId: "th_1", title: "CoreBot · Fix", worktreePath: r.wt });
      const { savedWork } = await saveThreadWork("th_1", "stop");
      assert.match(savedWork.take, /^git merge-recursive /);
      assert.deepEqual(await saveThreadWork("th_unknown", "stop"), {});
      const failing = await saveThreadWork("th_1", "stop", { saveWork: async () => Promise.reject(new Error("disk full")) });
      assert.match(failing.warning, /disk full/);
    });
  });

  it("stands between a worktree's leftovers and their reverting: what can't be saved isn't reverted", async () => {
    edit();
    await withHome(r.home, async () => {
      assert.equal((await saveLeftovers(r.wt)).reason, "reused");
      for (const save of [async () => Promise.reject(new Error("disk full")), async () => ({ ref: "x", incomplete: "a file is open" })]) {
        await assert.rejects(saveLeftovers(r.wt, { saveWork: save }), { code: "worktree-held" });
      }
    });
  });

  it("is made and listed by `worktree --save` and `--saved`", async () => {
    const cli = (...args) => runCli(["worktree", ...args], { home: r.home });
    assert.equal((await cli("--save", "--repo-path", r.wt)).json.savedWork, null);
    edit();
    const { savedWork } = (await cli("--save", "--repo-path", r.wt)).json;
    assert.deepEqual((await cli("--saved", "--repo-path", r.app)).json.savedWork.map((s) => s.ref), [savedWork.ref]);
    assert.deepEqual((await cli("--saved", "--repo-path", r.app, "--branch", "other")).json.savedWork, []);
    assert.equal((await cli("--save", "--saved")).code, 1);
  });
});

describe("saved work: when a run stops short", () => {
  it("names the stops that leave work undone", () => {
    assert.equal(stoppedShort({ status: "cancelled" }), "cancelled");
    assert.equal(stoppedShort({ status: "interrupted" }), "interrupted");
    assert.equal(stoppedShort({ status: "completed" }, { phase: "paused" }), "paused for low usage");
    assert.equal(stoppedShort({ status: "running" }, { phase: "armed" }), null);
    assert.equal(stoppedShort({ status: "completed" }), null);
  });

  const saver = () => {
    const saves = [];
    const logged = [];
    const it = createWorkSaver({
      readTracked: () => [{ threadId: "th_1" }, { threadId: "th_2" }, { threadId: "th_3", settled: true }],
      log: (event) => logged.push(event),
      save: async (id, reason) => (saves.push([id, reason]), { savedWork: { ref: "r" } }),
    });
    return { ...it, saves, logged };
  };

  it("saves once per run, again after a later one, and only for tracked threads", async () => {
    const s = saver();
    const stopped = (run) => ({ threads: [{ id: "th_1", status: "cancelled", latestRunId: run }, { id: "th_3", status: "cancelled" }, { id: "th_9", status: "cancelled" }] });
    await s.look(stopped("run_1"));
    await s.look(stopped("run_1"));
    assert.deepEqual(s.saves, [["th_1", "cancelled"]]);
    await s.look({ threads: [{ id: "th_1", status: "running", latestRunId: "run_2" }] });
    await s.look(stopped("run_2"));
    assert.equal(s.saves.length, 2);
    assert.deepEqual(s.logged, ["work-saved", "work-saved"]);
  });

  it("saves every open thread's once the backend is out of reach, not on a short gap", async () => {
    const s = saver();
    await s.unreachable(null, 1_000);
    await s.unreachable(0, UNREACHABLE_SAVE_MS - 1);
    assert.deepEqual(s.saves, []);
    await s.unreachable(0, UNREACHABLE_SAVE_MS);
    await s.unreachable(0, UNREACHABLE_SAVE_MS + 5_000);
    assert.deepEqual(s.saves, [["th_1", "backend unreachable"], ["th_2", "backend unreachable"]]);
  });
});
