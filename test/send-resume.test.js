// Resuming a thread in one call: `send --unsettle` unsettles the bot's own settled thread first (never another bot's),
// and a thread whose worktree folder a cleanup removed gets it made again before the turn. `launch --worktree` without
// --repo-path uses the project's folder, and passes --pr on. A stand-in backend; real git for the worktree.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import { BACKEND_ENV, registerBackend } from "../lib/backend/index.js";
import { run as send } from "../lib/cli/commands/send.js";
import { run as launch } from "../lib/cli/commands/launch.js";
import { setBotName } from "../lib/state/bots.js";
import { getThread, settleThreads, upsertThread } from "../lib/state/thread-store.js";
import { withHome } from "./cli-env.js";
import { guardChildProcesses } from "./helpers/child-guard.js";
import { gitIn, makeRepos } from "./repo-helpers.js";
import { BOT_ID } from "./fixtures.js";

guardChildProcesses();

/** A backend with one project (`folder`), threads whose `settled` the test sets, and a log of what reached it. */
function fakeBackend(folder) {
  const calls = [];
  const settled = new Set();
  const backend = {
    name: "resumable",
    connect: async () => ({}),
    projects: {
      list: async () => [{ id: "proj_1", title: "app", workspaceRoot: folder }],
      add: async () => ({}),
    },
    threads: {
      list: async () => [],
      get: async (_s, id) => ({ id, settled: settled.has(id) }),
      snapshot: async () => ({}),
      resolveId: async (_s, id) => id,
      owns: (_s, id) => String(id).startsWith("th_"),
    },
    turns: {
      launchOptions: () => ({ required: ["project"] }),
      launch: async (_s, spec) => {
        calls.push(["launch", spec.workspace]);
        return { threadId: "th_new", resumed: false, attachments: [], projectId: "proj_1", workspaceStrategy: null, branch: spec.workspace?.branch ?? null, messageId: "m_l" };
      },
      send: async (_s, threadId, _text, opts) => {
        calls.push(["send", threadId]);
        opts.beforeDispatch?.("m_1");
        return { messageId: "m_1" };
      },
      landing: async () => ({ landed: "started" }),
      wait: async () => ({}),
    },
    models: {
      validate: (_s, args) => ({ modelSelection: { model: args.model }, warnings: [] }),
      instanceOf: async () => null,
      set: async () => ({}),
    },
    organize: {
      settle: async (_s, id) => (settled.add(id), calls.push(["settle", id]), {}),
      unsettle: async (_s, id) => (settled.delete(id), calls.push(["unsettle", id]), {}),
      archive: async () => ({}),
      unarchive: async () => ({}),
      rename: async () => ({}),
      fork: async () => ({}),
    },
    worktrees: {
      prepare: async (_s, opts) => {
        calls.push(["prepare", opts]);
        return { path: path.join(folder, "..", "app-wt-CoreBot-9"), branch: opts.branch ?? `pr-${opts.pr}`, base: "x", baseSha: "a".repeat(40), headSha: "a".repeat(40), fastForwarded: false, ...(opts.pr ? { pr: { number: opts.pr, from: "origin", headSha: "a".repeat(40) } } : {}) };
      },
      holders: async () => ({ holders: [], checked: true }),
    },
  };
  return { backend, calls, settled };
}

async function inHome(fn) {
  const r = makeRepos();
  const fake = fakeBackend(r.app);
  const unregister = registerBackend(fake.backend);
  try {
    return await withHome(r.home, async () => {
      process.env[BACKEND_ENV] = "resumable";
      setBotName(BOT_ID, "CoreBot");
      upsertThread({ bot: BOT_ID, threadId: "th_1", backend: "resumable", projectId: "proj_1", worktreePath: r.wt, branch: "feature", title: "CoreBot · Fix", createdAt: new Date().toISOString() });
      upsertThread({ bot: "GuideBot", threadId: "th_2", backend: "resumable", title: "GuideBot · Other", createdAt: new Date().toISOString() });
      return await fn(fake, r);
    });
  } finally {
    unregister();
  }
}

const sendTo = (thread, flags = {}) => send({ values: { bot: BOT_ID, thread, prompt: "Carry on" }, flags, lists: {} });

describe("send --unsettle", () => {
  it("unsettles the bot's settled thread before the send, and only then", () =>
    inHome(async (fake) => {
      fake.settled.add("th_1");
      const out = await sendTo("th_1", { unsettle: true });
      assert.equal(out.unsettled, true);
      assert.deepEqual(fake.calls.map((c) => c[0]), ["unsettle", "send"]);
      fake.calls.length = 0;
      const again = await sendTo("th_1", { unsettle: true });
      assert.equal(Object.hasOwn(again, "unsettled"), false, "not settled: nothing to do");
      assert.deepEqual(fake.calls.map((c) => c[0]), ["send"]);
    }));

  it("unsettles a thread the store has Settled even before the backend says so", () =>
    inHome(async (fake) => {
      settleThreads([{ threadId: "th_1" }]);
      assert.equal(getThread("th_1").state, "settled");
      const out = await sendTo("th_1", { unsettle: true });
      assert.equal(out.unsettled, true);
      assert.deepEqual(fake.calls.map((c) => c[0]), ["unsettle", "send"]);
    }));

  it("never unsettles another bot's thread, even with --any-thread; without --unsettle nothing is unsettled", () =>
    inHome(async (fake) => {
      fake.settled.add("th_2");
      await assert.rejects(sendTo("th_2", { unsettle: true, "any-thread": true }), (e) => e.code === "unsettle-not-own" && /another bot's/.test(e.message));
      assert.deepEqual(fake.calls, [], "nothing reached the backend");
      fake.settled.add("th_1");
      await sendTo("th_1");
      assert.deepEqual(fake.calls.map((c) => c[0]), ["send"]);
    }));
});

describe("send to a thread whose worktree is gone", () => {
  it("makes it again on its branch, says so, then sends", () =>
    inHome(async (fake, r) => {
      rmSync(r.wt, { recursive: true, force: true });
      const out = await sendTo("th_1");
      assert.deepEqual([out.worktreeRecreated.branch, out.worktreeRecreated.from, out.worktreeRecreated.headSha], ["feature", "local", r.head]);
      assert.equal(gitIn(r.wt, "branch", "--show-current"), "feature");
      assert.deepEqual(fake.calls.map((c) => c[0]), ["send"]);
    }));

  it("fails before the turn, with a code, when its branch is gone everywhere", () =>
    inHome(async (fake, r) => {
      rmSync(r.wt, { recursive: true, force: true });
      gitIn(r.app, "worktree", "prune");
      gitIn(r.app, "branch", "-D", "feature");
      gitIn(r.app, "push", "-q", "origin", "--delete", "feature");
      await assert.rejects(sendTo("th_1"), (e) => e.code === "worktree-branch-gone");
      assert.deepEqual(fake.calls, []);
      assert.ok(!existsSync(r.wt));
    }));
});

describe("launch --worktree without --repo-path", () => {
  const launchWith = (values, flags = { worktree: true }) =>
    launch({ values: { bot: BOT_ID, project: "app", model: "m1", title: "Next", prompt: "Go", ...values }, flags, lists: {} });

  it("prepares the worktree in the project's folder, and passes --pr on", () =>
    inHome(async (fake, r) => {
      const out = await launchWith({ pr: "#7" });
      const prep = fake.calls.find((c) => c[0] === "prepare")[1];
      assert.equal(prep.repoPath, r.app);
      assert.equal(prep.pr, 7);
      assert.deepEqual(out.checkout.pr, { number: 7, from: "origin", headSha: "a".repeat(40) });
      assert.equal(out.checkout.branch, "pr-7");
    }));

  it("refuses --pr without --worktree, or with --base or --worktree-path", () =>
    inHome(async () => {
      for (const [values, flags] of [
        [{ pr: "7" }, {}],
        [{ pr: "7", base: "main", branch: "x" }, { worktree: true }],
        [{ pr: "7", "worktree-path": "/Users/me/x", branch: "x" }, { worktree: true }],
      ]) {
        await assert.rejects(launchWith(values, flags), /--pr needs --worktree/);
      }
      await assert.rejects(launchWith({ pr: "seven" }), /launch --pr requires --pr <number>/);
    }));
});
