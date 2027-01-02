// A worker's checkout (`worktree --worker`, lib/worktree/worker.js) against real git repositories: what is reused, what
// never is, that nothing is lost, and that lead launches and workers keep off each other's.
import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { openWorker } from "../lib/backend/index.js";
import { validateArgs } from "../lib/cli/commands/worktree.js";
import { captureFailures } from "../lib/cli/output.js";
import { parseArgv } from "../lib/cli/parse-args.js";
import { createBusyWorktrees } from "../lib/sessions/busy-worktrees.js";
import { updateBotEntry } from "../lib/state/bots.js";
import { listBots } from "../lib/state/bot-migrate.js";
import { upsertThread } from "../lib/state/thread-store.js";
import { tryClaimWorktree } from "../lib/state/worktree-claims.js";
import { isWorkerActive, listWorkerCheckouts, markWorkerCheckout } from "../lib/state/worker-checkouts.js";
import { runWorktreeCommand } from "../lib/worktree/prepare.js";
import { listSavedWork } from "../lib/worktree/saved-work.js";
import { prepareWorkerCheckout, releaseWorkerCheckout } from "../lib/worktree/worker.js";
import { BOT_ID, CLAUDE_SESSION_UUID, OTHER_THREAD_ID, THREAD_ID } from "./fixtures.js";
import { fakeBackend } from "./helpers/fake-backend.js";
import { removeAtEnd, tempDir } from "./helpers/temp.js";
import { withHome } from "./cli-env.js";
import { commitFile, gitIn, makeRepos, refusal } from "./repo-helpers.js";

/**
 * The repositories, with the app's ignore file covering what warms a checkout, made once and copied for each test (its
 * origin is named by a relative path, so a copy is its own). `wt`: also a bot's worktree on the unmerged branch `feature`.
 */
let template = null;
function repos({ wt = false } = {}) {
  if (!template) {
    template = makeRepos();
    removeAtEnd(template.root);
    gitIn(template.app, "worktree", "remove", "--force", template.wt);
    gitIn(template.app, "remote", "set-url", "origin", "../origin.git");
    gitIn(template.app, "remote", "set-head", "origin", "main");
    commitFile(template.app, ".gitignore", "ignored.txt\nnode_modules/\nLibrary/\n", { push: "main" });
  }
  const root = tempDir("gd-worker-", { real: true });
  cpSync(template.root, root, { recursive: true });
  const r = { root, app: path.join(root, "app"), wt: path.join(root, "app-wt-CoreBot-1"), head: template.head, home: path.join(root, "home") };
  if (wt) gitIn(r.app, "worktree", "add", "-q", r.wt, "feature");
  return r;
}

/** The bot, with the worktree tag it kept from when it went by its name. */
const nameBot = (r) => withHome(r.home, () => updateBotEntry(BOT_ID, (e) => Object.assign(e, { name: "CoreBot", worktreeTag: "CoreBot" })));

/**
 * A backend whose threads are `threads` (`{ id, path, holds }`), with the real worktree rules over them as T3's has:
 * one that holds is busy, one that let go is released.
 */
function workerOver(threads = [], { prepare, checked = true } = {}) {
  const at = (p) => threads.filter((t) => t.path === p && t.holds);
  const resolveBusy = async (botId, deps) => {
    const busy = createBusyWorktrees(botId, deps);
    for (const t of threads) if (t.holds) busy.hold(t.path, `thread ${t.id} is not settled`);
    const all = busy.result();
    return { ...all, releasedPaths: new Set(threads.filter((t) => !t.holds && !all.busyPaths.has(t.path)).map((t) => t.path)) };
  };
  const backend = fakeBackend({
    name: "t3",
    threads: { get: async (_s, id) => { const t = threads.find((x) => x.id === id); return t ? { id, holdsWorktree: t.holds } : null; }, owns: (_s, id) => String(id).includes(":") },
    worktrees: {
      prepare: async (_s, opts) => (prepare ?? ((o) => runWorktreeCommand(o, { resolveBusy, upstream: null })))(opts),
      holders: async (_s, { path: p }) => ({ holders: at(p).map((t) => ({ threadId: t.id, reason: "not settled" })), checked }),
    },
  });
  // The worker calls a group's method with its session first, as every backend's does.
  const open = openWorker({ backend });
  return { ...open, threads: { ...open.threads, owns: (id) => String(id).includes(":") } };
}

const ask = (r, o = {}, deps = {}) => withHome(r.home, () => prepareWorkerCheckout({ repoPath: r.app, cwd: r.app, ...o }, { worker: workerOver(), env: {}, ...deps }));
const done = (r, at) => withHome(r.home, () => releaseWorkerCheckout(at));
const branches = (r) => gitIn(r.app, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n");

describe("worktree --worker", () => {
  let r;
  beforeEach(() => {
    r = repos();
  });

  it("makes a checkout next to the repository when none is free, on a new branch at the caller's HEAD", async () => {
    const mine = commitFile(r.app, "a.txt", "1\n");
    const got = await ask(r, { ticket: "w12345678" });
    assert.equal(got.action, "create");
    assert.equal(got.reused, false);
    assert.equal(got.path, path.join(r.root, "app-wt-worker-1"));
    assert.equal(got.branch, "worker/w12345678");
    assert.equal(got.headSha, mine, "starts at the unpushed commit its parent has");
    assert.equal(gitIn(got.path, "branch", "--show-current"), "worker/w12345678");
  });

  it("reuses a finished worker's checkout, keeps its branch and commits, and takes the warm one first", async () => {
    const one = await ask(r);
    const two = await ask(r);
    assert.notEqual(one.path, two.path, "the first is in use, so the second gets its own");
    mkdirSync(path.join(two.path, "game", "Library"), { recursive: true });
    const work = commitFile(two.path, "b.txt", "work\n");
    await done(r, one.path);
    await done(r, two.path);

    const three = await ask(r);
    assert.equal(three.action, "reuse");
    assert.equal(three.path, two.path);
    assert.equal(three.warm, true);
    assert.equal(three.keptBranch, two.branch);
    assert.equal(gitIn(r.app, "rev-parse", two.branch), work, "the last worker's commit is still on its branch");
    assert.ok(existsSync(path.join(two.path, "game", "Library")), "its caches are kept");
    assert.equal((await ask(r)).path, one.path, "then the cold one");
    assert.equal((await ask(r)).action, "create", "and a new one only when both are taken");
  });

  it("never takes one with uncommitted changes, and changes nothing in it", async () => {
    const one = await ask(r);
    writeFileSync(path.join(one.path, "draft.txt"), "not committed\n");
    await done(r, one.path);
    const two = await ask(r);
    assert.equal(two.action, "create");
    assert.ok(existsSync(path.join(one.path, "draft.txt")));
    assert.equal(gitIn(one.path, "branch", "--show-current"), one.branch);
  });

  it("saves what a worker that is gone left unfinished, once, and tells the next one how to take it", async () => {
    const one = await ask(r);
    writeFileSync(path.join(one.path, "draft.txt"), "not committed\n");
    assert.equal((await ask(r)).savedWork, undefined, "one still at work is left alone");
    await done(r, one.path);
    const next = await ask(r);
    assert.deepEqual(next.savedWork.map((s) => [s.branch, s.reason]), [[one.branch, "worker ended"]]);
    assert.equal(gitIn(r.app, "cat-file", "-p", `${next.savedWork[0].ref}/work:draft.txt`), "not committed");
    assert.match(next.savedWork[0].take, /^git merge-recursive /);
    assert.deepEqual((await ask(r)).savedWork.map((s) => s.ref), [next.savedWork[0].ref]);
  });

  it("saves the work of a worker nobody heard from for a day, and of one that was cancelled", async () => {
    const lost = await ask(r);
    writeFileSync(path.join(lost.path, "lost.txt"), "1\n");
    const cancelled = await ask(r, {}, { env: { T3CODE_THREAD_ID: THREAD_ID } });
    writeFileSync(path.join(cancelled.path, "cancelled.txt"), "1\n");
    const worker = workerOver([{ id: THREAD_ID, path: cancelled.path, holds: true }]);
    const get = worker.threads.get;
    const over = { ...worker, threads: { ...worker.threads, get: async (id) => ({ ...(await get(id)), status: "cancelled" }) } };
    assert.deepEqual((await ask(r, {}, { worker: over })).savedWork.map((s) => s.reason), ["worker cancelled"]);
    await ask(r, {}, { worker: over, nowMs: Date.now() + 25 * 60 * 60_000 });
    assert.ok(existsSync(path.join(lost.path, "lost.txt")), "its checkout stays as it is");
    assert.ok((await listSavedWork(r.app)).some((s) => s.reason === "worker unreachable" && s.branch === lost.branch));
  });

  it("never takes one a commit would be lost from: a detached HEAD no branch has", async () => {
    const one = await ask(r);
    gitIn(one.path, "checkout", "-q", "--detach");
    const sha = commitFile(one.path, "c.txt", "only here\n");
    await done(r, one.path);
    assert.equal((await ask(r)).action, "create");
    assert.equal(gitIn(one.path, "rev-parse", "HEAD"), sha);
  });

  it("keeps an ignored file the new branch would overwrite", async () => {
    gitIn(r.app, "checkout", "-q", "-b", "tracks-it");
    gitIn(r.app, "rm", "-q", "--cached", ".gitignore");
    writeFileSync(path.join(r.app, "ignored.txt"), "from the branch\n");
    gitIn(r.app, "add", "-f", "ignored.txt");
    gitIn(r.app, "commit", "-q", "-m", "track it");
    gitIn(r.app, "checkout", "-q", "-f", "main");
    const one = await ask(r);
    writeFileSync(path.join(one.path, "ignored.txt"), "mine\n");
    await done(r, one.path);
    const two = await ask(r, { branch: "tracks-it" });
    assert.equal(two.action, "create");
    assert.match(two.skipped[0], /app-wt-worker-1/);
    assert.equal(gitIn(one.path, "status", "--porcelain"), "");
  });

  it("takes a worktree whose threads are settled as it is: no revert, no branch deleted", async () => {
    r = repos({ wt: true });
    await nameBot(r);
    const worker = workerOver([{ id: THREAD_ID, path: r.wt, holds: false }]);
    const before = branches(r);
    const got = await ask(r, { bot: BOT_ID }, { worker });
    assert.equal(got.action, "reuse");
    assert.equal(got.path, r.wt);
    assert.equal(got.keptBranch, "feature");
    assert.deepEqual(branches(r).filter((b) => before.includes(b)), before);
    assert.equal(gitIn(r.app, "rev-parse", "feature"), r.head);
  });

  it("leaves a settled thread's uncommitted changes alone, where a launch would revert them", async () => {
    r = repos({ wt: true });
    await nameBot(r);
    writeFileSync(path.join(r.wt, "draft.txt"), "not committed\n");
    const got = await ask(r, { bot: BOT_ID }, { worker: workerOver([{ id: THREAD_ID, path: r.wt, holds: false }]) });
    assert.equal(got.path, path.join(r.root, "app-wt-CoreBot-2"));
    assert.ok(existsSync(path.join(r.wt, "draft.txt")));
  });

  it("leaves one a thread still has", async () => {
    r = repos({ wt: true });
    await nameBot(r);
    const got = await ask(r, { bot: BOT_ID }, { worker: workerOver([{ id: THREAD_ID, path: r.wt, holds: true }]) });
    assert.equal(got.action, "create");
  });

  it("doesn't take a left one when the backend can't say whether a thread is in it", async () => {
    const one = await ask(r);
    commitFile(one.path, "b.txt", "work\n");
    await done(r, one.path);
    assert.equal((await ask(r, {}, { worker: workerOver([], { checked: false }) })).action, "create");
  });

  it("gives workers that ask at the same time one each", async () => {
    const free = await ask(r);
    await done(r, free.path);
    // One home around all three: withHome sets process.env, so calls of it can't overlap.
    const one = () => prepareWorkerCheckout({ repoPath: r.app, cwd: r.app }, { worker: workerOver(), env: {} });
    const got = await withHome(r.home, () => Promise.all([one(), one(), one()]));
    assert.equal(new Set(got.map((g) => g.path)).size, 3);
    assert.equal(got.filter((g) => g.reused).length, 1);
  });

  it("is kept from lead launches while a worker has it, and from workers while a launch has claimed it", async () => {
    const one = await ask(r);
    await withHome(r.home, async () => {
      const held = createBusyWorktrees("worker").result();
      assert.ok(held.heldPaths.has(one.path));
      assert.match(held.pathReasons.get(one.path), /a worker has it/);
      releaseWorkerCheckout(one.path);
      assert.equal(createBusyWorktrees("worker").result().busyPaths.size, 0, "free for a launch once it is done");
      assert.ok(tryClaimWorktree("worker", { path: one.path, branch: "feature/lead" }));
    });
    assert.equal((await ask(r)).action, "create");
  });

  it("is free once the thread the worker ran in is settled, or the worker was silent for a day", async () => {
    const both = workerOver([{ id: THREAD_ID, path: r.app, holds: true }, { id: OTHER_THREAD_ID, path: r.app, holds: true }]);
    const one = await ask(r, {}, { worker: both, env: { T3CODE_THREAD_ID: THREAD_ID } });
    const two = await ask(r, {}, { worker: both, env: { T3CODE_THREAD_ID: OTHER_THREAD_ID } });
    const worker = workerOver([{ id: THREAD_ID, path: r.app, holds: false }, { id: OTHER_THREAD_ID, path: r.app, holds: true }]);
    assert.equal((await ask(r, {}, { worker })).path, one.path);
    await withHome(r.home, () => {
      const record = listWorkerCheckouts().find((c) => c.path === two.path);
      assert.equal(isWorkerActive(record), true);
      assert.equal(isWorkerActive(record, { nowMs: Date.now() + 25 * 60 * 60_000 }), false);
    });
  });

  it("stays a thread's that asked for it and is silent for days, until that is settled", async () => {
    const days = { nowMs: Date.now() + 3 * 24 * 60 * 60_000 };
    const held = (holds) => workerOver([{ id: THREAD_ID, path: r.app, holds }]);
    const one = await ask(r, {}, { worker: held(true), env: { T3CODE_THREAD_ID: THREAD_ID } });
    assert.notEqual((await ask(r, { threadHolds: true }, { worker: held(true), ...days })).path, one.path);
    assert.equal((await ask(r, {}, { worker: held(false), ...days })).path, one.path);
    // One of a delegated task ends with its turn; a day without a sign of it means it is gone.
    const task = await ask(r, { ticket: "w0000000c" }, { worker: held(true), env: { T3CODE_THREAD_ID: THREAD_ID } });
    assert.equal((await ask(r, {}, { worker: held(true), ...days })).path, task.path);
  });

  it("is never the one the caller is in", async () => {
    const one = await ask(r);
    await done(r, one.path);
    const mine = { repoPath: one.path, cwd: path.join(one.path, "deep", "down") };
    mkdirSync(mine.cwd, { recursive: true });
    assert.notEqual((await ask(r, mine)).path, one.path);
    assert.equal(gitIn(one.path, "branch", "--show-current"), one.branch);
    const e = await refusal(() => ask(r, { ...mine, branch: one.branch }));
    assert.match(e.message, /which this runs in itself/);
    // One that asks again from inside its own has it.
    const own = await ask(r, { ticket: "w0000000d" });
    assert.equal((await ask(r, { ticket: "w0000000d", repoPath: own.path, cwd: own.path })).action, "resume");
  });

  it("is never borrowed when the caller is in the idle one", async () => {
    r = repos({ wt: true });
    const idle = { index: 1, path: r.wt, branch: "feature", reusable: true, idle: { branch: "feature", threadIds: [THREAD_ID] }, reason: "idle" };
    const prepare = async (opts) => (opts.explainOnly ? { worktrees: [idle] } : assert.fail("asked for an idle one"));
    assert.equal((await ask(r, { repoPath: r.wt, cwd: r.wt }, { worker: workerOver([], { prepare }) })).action, "create");
  });

  it("is a launch's again that failed and is tried once more", async () => {
    const launch = () => ask(r, { branch: "feat/x", threadHolds: true });
    const one = await launch();
    const two = await launch();
    assert.deepEqual([two.action, two.path], ["resume", one.path]);
    assert.equal((await refusal(() => ask(r, { branch: "feat/x" }))).code, "worktree-branch-checked-out", "not a worker's meanwhile");
  });

  it("is no longer the worker's once a launch or a thread has it", async () => {
    const records = () => withHome(r.home, () => listWorkerCheckouts().map((c) => c.branch));
    const one = await ask(r);
    gitIn(one.path, "switch", "-q", "--detach", "origin/main");
    await done(r, one.path);
    const launched = await withHome(r.home, () => runWorktreeCommand({ botId: "worker", repoPath: r.app, branch: "lead/one" }, { upstream: null }));
    assert.equal(launched.path, one.path);
    assert.deepEqual(await records(), []);
    const two = await ask(r);
    await done(r, two.path);
    assert.equal((await ask(r, { threadHolds: true })).path, two.path);
    assert.deepEqual(await records(), []);
  });

  it("gives a worker that asks again with its branch the checkout it has, and refuses it to another", async () => {
    const one = await ask(r, { branch: "fix/it", ticket: "w00000001" });
    writeFileSync(path.join(one.path, "draft.txt"), "going on\n");
    const again = await ask(r, { branch: "fix/it", ticket: "w00000001" });
    assert.equal(again.action, "resume");
    assert.equal(again.path, one.path);
    assert.ok(existsSync(path.join(one.path, "draft.txt")));
    const e = await refusal(() => ask(r, { branch: "fix/it", ticket: "w00000002" }));
    assert.equal(e.code, "worktree-branch-checked-out");
    assert.match(e.message, /in use/);
    assert.equal((await refusal(() => ask(r, { branch: "main" }))).code, "worktree-branch-checked-out", "nor the main checkout's branch");
  });

  it("uses a branch that exists as it is, and tracks one only origin has", async () => {
    gitIn(r.app, "branch", "-q", "-D", "feature");
    const tracked = await ask(r, { branch: "feature", base: "origin/main" });
    assert.equal(tracked.existingBranch, true);
    assert.equal(tracked.headSha, r.head);
    assert.equal(tracked.base, undefined, "the base asked for was not used, and it says so by leaving it out");
    assert.equal(gitIn(tracked.path, "rev-parse", "--abbrev-ref", "feature@{upstream}"), "origin/feature");
  });

  it("refuses a base or a branch name git doesn't know before it changes anything", async () => {
    assert.equal((await refusal(() => ask(r, { base: "nope" }))).code, "bad-base");
    assert.equal((await refusal(() => ask(r, { branch: "a..b" }))).code, "invalid-branch");
    assert.deepEqual(await withHome(r.home, () => listWorkerCheckouts()), []);
  });

  it("borrows the clean checkout of the bot's own idle thread before making a new one", async () => {
    const asked = [];
    const idle = { index: 1, path: r.wt, branch: "feature", reusable: true, idle: { branch: "feature", threadIds: [THREAD_ID] }, reason: "idle" };
    const prepare = async (opts) => {
      asked.push(opts);
      if (opts.explainOnly) return { worktrees: [idle] };
      return { action: "reuse", path: r.wt, reusedIdle: { branch: "feature" } };
    };
    r = repos({ wt: true });
    idle.path = r.wt;
    const got = await ask(r, {}, { worker: workerOver([], { prepare }) });
    assert.equal(got.path, r.wt);
    assert.equal(got.keptBranch, "feature");
    assert.equal(asked[1].keepLeftovers, true, "with nothing reverted");
  });

  it("warns when the disk is nearly full", async () => {
    const got = await ask(r, {}, { statfs: () => ({ bavail: 8, bsize: 1024 ** 3 }) });
    assert.match(got.warnings[0], /only 8\.0 GB free/);
  });

  it("keeps a thread's checkout claimed instead of recording a worker", async () => {
    const got = await ask(r, { threadHolds: true });
    await withHome(r.home, () => {
      assert.deepEqual(listWorkerCheckouts(), []);
      assert.ok(createBusyWorktrees("worker").result().busyPaths.has(got.path));
    });
  });
});

describe("the command's arguments", () => {
  const checked = (...argv) => validateArgs(parseArgv(["worktree", ...argv]));

  it("need no --bot or --repo-path for a worker, as a batch's dry run checks them too", async () => {
    assert.equal(checked("--worker").repoPath, process.cwd());
    assert.equal(checked("--worker", "--ticket", "w0000000e", "--branch", "fix/a").ticket, "w0000000e");
    assert.deepEqual(checked("--worker", "--release", "/repos/app-wt-worker-1"), { release: "/repos/app-wt-worker-1" });
    await assert.rejects(captureFailures(async () => checked("--worker", "--pr", "7")), /takes no --pr/);
    await assert.rejects(captureFailures(async () => checked("--branch", "a")), /requires --bot/);
  });
});

describe("whose pool a worker's checkout comes from", () => {
  const poolPath = (got) => path.basename(got.path);

  it("is the bot's whose thread it runs in, by the thread's id or its worktree", async () => {
    const r = repos({ wt: true });
    await nameBot(r);
    await withHome(r.home, () => upsertThread({ bot: BOT_ID, backend: "t3", threadId: THREAD_ID, worktreePath: r.wt, createdAt: new Date().toISOString() }));
    const worker = workerOver([{ id: THREAD_ID, path: r.wt, holds: true }]);
    assert.equal(poolPath(await ask(r, {}, { worker, env: { T3CODE_THREAD_ID: THREAD_ID } })), "app-wt-CoreBot-2");
    assert.equal(poolPath(await ask(r, { cwd: r.wt, repoPath: r.wt }, { worker })), "app-wt-CoreBot-3");
  });

  it("is the bot's whose worktree name it stands in, or whose worker its parent is", async () => {
    const r = repos({ wt: true });
    await nameBot(r);
    const worker = workerOver([{ id: THREAD_ID, path: r.wt, holds: true }]);
    const one = await ask(r, { cwd: r.wt }, { worker });
    assert.equal(poolPath(one), "app-wt-CoreBot-2");
    assert.equal(poolPath(await ask(r, { cwd: one.path }, { worker })), "app-wt-CoreBot-3");
  });

  it("is its own pool for a session no bot started, which is no bot to migrate", async () => {
    const r = repos();
    const got = await ask(r, {}, { env: { CLAUDE_CODE_SESSION_ID: CLAUDE_SESSION_UUID } });
    assert.equal(poolPath(got), "app-wt-worker-1");
    assert.deepEqual(await withHome(r.home, () => listBots().legacy), []);
  });
});

describe("the worker's record", () => {
  it("is marked done and taken again by its ticket", async () => {
    const r = repos();
    const got = await ask(r, { ticket: "w0000000a" });
    await withHome(r.home, () => {
      const mine = (c) => c.ticket === "w0000000a";
      assert.ok(markWorkerCheckout(mine, { done: true }).doneAt);
      assert.equal(listWorkerCheckouts().some((c) => isWorkerActive(c)), false);
      assert.equal(markWorkerCheckout(mine, { done: false }).path, got.path);
      assert.equal(listWorkerCheckouts().some((c) => isWorkerActive(c)), true);
      assert.equal(markWorkerCheckout((c) => c.ticket === "other", { done: true }), null);
    });
    await assert.rejects(withHome(r.home, () => releaseWorkerCheckout(r.app)), /was not given to a worker/);
  });
});
