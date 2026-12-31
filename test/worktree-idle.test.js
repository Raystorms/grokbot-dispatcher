// Real git, with a T3 shell and dispatch that follow the thread's actual workspace.
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { findBackend } from "../lib/backend/index.js";
import { resolveBusyWorktreePaths } from "../lib/backend/t3/worktree-busy.js";
import { run as launch } from "../lib/cli/commands/launch.js";
import { run as send } from "../lib/cli/commands/send.js";
import { run as worktree } from "../lib/cli/commands/worktree.js";
import { parseArgv } from "../lib/cli/parse-args.js";
import { setBotName } from "../lib/state/bots.js";
import { claimStoredThread } from "../lib/state/thread-claim.js";
import { getThread, upsertThread } from "../lib/state/thread-store.js";
import { setWorktreeSkipLfs, skipLfsByPath } from "../lib/state/worktree-options.js";
import { readActiveWorktreeClaims } from "../lib/state/worktree-claims.js";
import { runWorktreeCommand } from "../lib/worktree/prepare.js";
import { withHome } from "./cli-env.js";
import { BOT_ID, OTHER_BOT_ID, SESSION_TOKEN, THREAD_ID } from "./fixtures.js";
import { commitFile, gitIn, makeRepos } from "./repo-helpers.js";

function setup(t, fn) {
  const r = makeRepos();
  gitIn(r.app, "remote", "set-head", "origin", "main");
  const first = { id: THREAD_ID, status: "completed", worktreePath: r.wt, branch: "feature" };
  const threads = [first];
  const deps = {
    token: SESSION_TOKEN, resolveBusy: resolveBusyWorktreePaths,
    getShellSnapshot: async () => structuredClone({ threads }),
    getThreadSnapshot: async () => ({ projection: { runs: [{ status: "completed" }] } }),
    dispatchSimple: async (_token, command) => {
      const thread = threads.find((item) => item.id === command.threadId);
      assert.equal(command.type, "thread.metadata.update");
      assert.equal(command.expectedBranch, thread.branch);
      assert.equal(command.expectedWorktreePath, thread.worktreePath);
      thread.worktreePath = command.worktreePath;
    },
  };
  const backend = findBackend("t3");
  t.mock.method(backend, "connect", async () => ({}));
  t.mock.method(backend.models, "validate", (_, args) => ({ modelSelection: args, warnings: [] }));
  t.mock.method(backend.worktrees, "prepare", (_, opts) => runWorktreeCommand({ ...opts, worktreeTag: "CoreBot" }, deps));
  t.mock.method(backend.projects, "list", async () => [{ id: "proj_1", title: "app", workspaceRoot: r.app }]);
  t.mock.method(backend.turns, "launch", async (_, { workspace }) => {
    const id = `th_${threads.length}`;
    const { path: worktreePath, branch } = workspace;
    assert.equal(gitIn(worktreePath, "branch", "--show-current"), branch);
    threads.push({ id, worktreePath, branch, status: "interrupted" });
    return { threadId: id, projectId: "proj_1", branch, messageId: "m_1", attachments: [] };
  });
  t.mock.method(backend.turns, "send", async (_, id, _text, opts) => {
    const thread = threads.find((item) => item.id === id);
    assert.equal(gitIn(thread.worktreePath, "branch", "--show-current"), thread.branch);
    opts.beforeDispatch("m_2");
    return { messageId: "m_2" };
  });
  t.mock.method(backend.turns, "landing", async () => ({ landed: "started" }));
  const start = (name, ...flags) => launch(parseArgv(["launch", "--bot", BOT_ID, "--model", "m1", "--instance", "codex", "--project", "app",
    "--title", "Fix", "--prompt", "Go", "--worktree", "--repo-path", r.app, "--branch", name, "--review", "off", "--force", ...flags]));
  const explain = () => worktree(parseArgv(["worktree", "--bot", BOT_ID, "--repo-path", r.app, "--explain"]));
  return withHome(r.home, async () => {
    setBotName(BOT_ID, "CoreBot");
    upsertThread({ bot: BOT_ID, threadId: first.id, projectId: "proj_1", worktreePath: r.wt, branch: first.branch });
    return fn({ ...r, first, threads, deps, start, explain });
  });
}

describe("idle T3 worktrees", () => {
  it("launch reuses one checkout through completed and interrupted turns, then send restores the old branch", (t) =>
    setup(t, async ({ app, wt, first, head, start, explain, deps }) => {
      const idle = { branch: "feature", threadIds: [first.id] };
      const info = (await explain()).worktrees[0];
      assert.deepEqual(info.idle, idle);
      assert.equal(info.reusable, true);
      assert.match(info.reason, /idle.*remote branch/);
      const preview = await runWorktreeCommand({ botId: BOT_ID, worktreeTag: "CoreBot", repoPath: app, branch: "second", dryRun: true }, deps);
      assert.deepEqual(preview.reusedIdle, idle);
      assert.equal(first.worktreePath, wt);
      assert.equal(gitIn(wt, "branch", "--show-current"), "feature");

      const second = await start("second");
      assert.deepEqual(second.checkout.reusedIdle, idle);
      assert.equal(getThread(second.threadId).worktreePath, wt);
      assert.equal(getThread(first.id).worktreePath, first.worktreePath);
      assert.equal(getThread(first.id).state, "active");
      assert.equal(existsSync(first.worktreePath), false);
      const nextHead = commitFile(wt, "next.txt", "next", { push: "second" });
      const third = await start("third");
      assert.deepEqual(third.checkout.reusedIdle, { branch: "second", threadIds: [second.threadId] });
      assert.equal(getThread(third.threadId).worktreePath, wt);
      assert.equal(gitIn(app, "worktree", "list", "--porcelain").match(/^worktree /gm).length, 2);
      assert.equal(gitIn(app, "rev-parse", "second"), nextHead);
      writeFileSync(path.join(wt, "scratch.txt"), "keep");
      const sent = await send(parseArgv(["send", "--bot", BOT_ID, "--thread", first.id, "--prompt", "Continue", "--despite-request", "--force-context"]));
      assert.equal(sent.landed, "started");
      assert.equal(sent.worktreeRecreated.headSha, head);
      assert.equal(sent.worktreeRecreated.path, first.worktreePath);
      assert.equal(gitIn(wt, "branch", "--show-current"), "third");
      assert.equal(gitIn(wt, "status", "--porcelain"), "?? scratch.txt");
    }));

  it("accepts HEAD contained in a different remote branch and preserves even a fully merged local branch", (t) =>
    setup(t, async ({ wt, app, start, head }) => {
      gitIn(wt, "push", "origin", "HEAD:main");
      gitIn(wt, "push", "origin", "--delete", "feature");
      gitIn(app, "pull", "--ff-only");
      commitFile(app, "more.txt", "more", { push: "main" });
      const out = await start("next");
      assert.equal(out.checkout.reusedIdle.branch, "feature");
      assert.equal(gitIn(wt, "branch", "--show-current"), "next");
      assert.equal(gitIn(app, "rev-parse", "refs/heads/feature"), head);
    }));

  it("confirms a lost reply in T3 and preserves the old checkout's LFS setting", (t) =>
    setup(t, async ({ app, root, wt, first, start, deps }) => {
      // Even a free merged checkout with LFS content comes after an eligible skip-LFS tree.
      const normal = path.join(root, "app-wt-CoreBot-2");
      gitIn(app, "worktree", "add", "-b", "normal", normal, "main");
      setWorktreeSkipLfs(BOT_ID, wt, true);
      const dispatch = deps.dispatchSimple;
      deps.dispatchSimple = async (...args) => {
        await dispatch(...args);
        throw Object.assign(new Error("connection closed"), { outcomeUnknown: true });
      };
      const out = await start("next", "--skip-lfs");
      assert.equal(out.checkout.reusedIdle.branch, "feature");
      assert.equal(getThread(first.id).worktreePath, first.worktreePath);
      assert.equal(skipLfsByPath(BOT_ID)[first.worktreePath], true);
      assert.equal(gitIn(normal, "branch", "--show-current"), "normal");
    }));

  it("refuses a new run after planning and releases the claim", (t) =>
    setup(t, async ({ wt, first, start, deps }) => {
      const read = deps.getShellSnapshot;
      let calls = 0;
      deps.getShellSnapshot = async () => {
        if (++calls === 2) first.activeRunId = "run_2";
        return read();
      };
      await assert.rejects(start("next"), { code: "worktree-held" });
      assert.equal(first.worktreePath, wt);
      assert.equal(gitIn(wt, "branch", "--show-current"), "feature");
      assert.deepEqual(readActiveWorktreeClaims(BOT_ID), []);
    }));

  it("catches a held run arriving during the path change even when the shell still shows completed", (t) =>
    setup(t, async ({ wt, first, start, deps }) => {
      deps.getThreadSnapshot = async () => ({
        runs: first.worktreePath === wt ? [] : [{ status: "queued", queueHeld: true }],
      });
      await assert.rejects(start("next"), { code: "worktree-held" });
      assert.equal(first.worktreePath, wt);
      assert.equal(getThread(first.id).worktreePath, wt);
      assert.equal(gitIn(wt, "branch", "--show-current"), "feature");
    }));

  it("restores the original path without cleaning when an edit lands during the move", (t) =>
    setup(t, async ({ wt, first, start, deps }) => {
      const dispatch = deps.dispatchSimple;
      deps.dispatchSimple = async (...args) => {
        await dispatch(...args);
        writeFileSync(path.join(wt, "scratch.txt"), "keep");
      };
      await assert.rejects(start("next"), { code: "worktree-held" });
      assert.equal(first.worktreePath, wt);
      assert.equal(getThread(first.id).worktreePath, wt);
      assert.equal(gitIn(wt, "status", "--porcelain"), "?? scratch.txt");
      assert.equal(gitIn(wt, "branch", "--show-current"), "feature");
      assert.deepEqual(readActiveWorktreeClaims(BOT_ID), []);
    }));

  for (const [name, change] of [
    ["active run", ({ first }) => { first.activeRunId = "run_2"; }],
    ["a held queue hidden by the shell", ({ deps }) => {
      deps.getThreadSnapshot = async () => ({ projection: { runs: [{ status: "queued", queueHeld: true }] } });
    }],
    ["an unavailable run list", ({ deps }) => { deps.getThreadSnapshot = async () => { throw new Error("offline"); }; }],
    ["queued turn", ({ first }) => { first.status = "queued"; }],
    ["pending request", ({ first }) => { first.pendingRuntimeRequest = { id: "rq_1" }; }],
    ["background work", ({ first }) => { first.pendingBackgroundTasks = [{ taskId: "job" }]; }],
    ["another thread", ({ first, threads }) => threads.push({ ...first, id: "th_other" })],
    ["another bot", ({ first }) => claimStoredThread({ threadId: first.id, bot: OTHER_BOT_ID }, { force: true })],
    ["tracked edit", ({ wt }) => writeFileSync(path.join(wt, "feature.txt"), "edited")],
    ["hidden untracked file", ({ wt }) => {
      gitIn(wt, "config", "status.showUntrackedFiles", "no");
      writeFileSync(path.join(wt, "scratch.txt"), "new");
    }],
    ["local-only commit even with a tag", ({ wt }) => {
      commitFile(wt, "local.txt", "local");
      gitIn(wt, "tag", "saved");
    }],
  ]) {
    it(`creates another checkout when blocked by ${name}`, (t) => setup(t, async (r) => {
      change(r);
      const before = gitIn(r.wt, "status", "--porcelain", "-uall");
      assert.equal((await r.explain()).worktrees[0].reusable, false);
      const out = await r.start("next");
      assert.notEqual(getThread(out.threadId).worktreePath, r.wt);
      assert.equal(r.first.worktreePath, r.wt);
      assert.equal(gitIn(r.wt, "branch", "--show-current"), "feature");
      assert.equal(gitIn(r.wt, "status", "--porcelain", "-uall"), before);
    }));
  }
});
