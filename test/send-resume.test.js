// Resuming a thread in one call: a thread whose worktree folder a cleanup removed gets it made again before the turn.
// `launch --worktree` without --repo-path uses the project's folder, and passes --pr on. A stand-in backend; real git
// for the worktree.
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
import { commitFile, gitIn, makeRepos } from "./repo-helpers.js";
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

describe("send into a settled thread", () => {
  it("marks it reopened by the bot, so the watcher tracks it again (a thread the user types in stays settled)", () =>
    inHome(async () => {
      settleThreads([{ threadId: "th_1", settledAt: new Date().toISOString() }]);
      await sendTo("th_1");
      assert.ok(getThread("th_1").reopenedAt);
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

  it("refuses --pr without --worktree, or with --base, naming the combination that works", () =>
    inHome(async (fake) => {
      await assert.rejects(launchWith({ pr: "7" }, {}), (e) => /--pr needs --worktree/.test(e.message) && /Add --worktree/.test(e.problems[0].fix));
      await assert.rejects(
        launchWith({ pr: "7", base: "main", branch: "x" }),
        (e) => /use only one of --pr or --base/.test(e.message) && /Drop --base to start from pull request #7's head/.test(e.problems[0].fix),
      );
      await assert.rejects(launchWith({ pr: "seven" }), /launch --pr requires --pr <number>/);
      // A --worktree-path without --branch is refused, never swapped for a worktree of the project (Codex review).
      await assert.rejects(launchWith({ "worktree-path": "/Users/me/elsewhere" }), /--worktree-path needs --branch/);
      assert.equal(fake.calls.some((c) => c[0] === "prepare"), false);
    }));

  it("--pr with --worktree-path: launches into that worktree as it is when it has the pull request's head, else worktree-not-on-pr", () =>
    inHome(async (fake, r) => {
      gitIn(r.wt, "push", "-q", "origin", "HEAD:refs/pull/7/head");
      const out = await launchWith({ pr: "#7", "worktree-path": r.wt, branch: "feature" });
      assert.deepEqual(out.checkout, { branch: "feature", pr: { number: 7, from: "origin", headSha: r.head } });
      assert.deepEqual(fake.calls.find((c) => c[0] === "launch")[1], { type: "worktree", path: r.wt, branch: "feature" });
      assert.equal(fake.calls.some((c) => c[0] === "prepare"), false, "used as it is, not prepared");

      // Pull request #8 is one commit past the worktree: refused before the thread is made.
      commitFile(r.wt, "more.txt", "more\n");
      gitIn(r.wt, "push", "-q", "origin", "HEAD:refs/pull/8/head");
      gitIn(r.wt, "reset", "-q", "--hard", "HEAD~1");
      const before = fake.calls.length;
      await assert.rejects(
        launchWith({ pr: "8", "worktree-path": r.wt, branch: "feature" }),
        (e) => e.code === "worktree-not-on-pr" && /behind it/.test(e.message) && /--repo-path <repo> --pr 8/.test(e.hint),
      );
      assert.equal(fake.calls.length, before, "nothing reached the backend");
    }));
});

describe("send --fold", () => {
  it("asks the backend to fold into the bot's own queued message (its sent log says which), and says landed: folded", () =>
    inHome(async (fake) => {
      // A first send queued m_1 (recorded in the bot's sent log); the second folds into it.
      await sendTo("th_1");
      let asked = null;
      fake.backend.turns.send = async (_s, _threadId, _text, opts) => {
        asked = { fold: opts.fold, mine: opts.ownMessage?.("m_1"), user: opts.ownMessage?.("m_user") };
        opts.beforeDispatch?.("m_1");
        return { messageId: "m_1", foldedInto: "run_3", followUpMode: "fold", dispatchMode: "queued-run.edit", queued: true };
      };
      fake.backend.turns.landing = async () => ({ landed: "queued", runId: "run_3" });
      const out = await sendTo("th_1", { fold: true });
      assert.deepEqual(asked, { fold: true, mine: true, user: false });
      assert.deepEqual([out.landed, out.runLanded, out.foldedInto], ["folded", "queued", "run_3"]);
    }));

  it("without --fold the backend is asked nothing of it", () =>
    inHome(async (fake) => {
      let opts = null;
      fake.backend.turns.send = async (_s, _t, _x, o) => ((opts = o), { messageId: "m_2" });
      await sendTo("th_1");
      assert.equal(opts.fold, undefined);
      assert.equal(opts.ownMessage, undefined);
    }));
});

describe("send --fold with --key", () => {
  it("an edit whose reply was lost is never replayed as landed: the retry asks for a read (command-key-unfinished)", () =>
    inHome(async (fake) => {
      fake.backend.turns.send = async (_s, _t, _x, opts) => {
        // The bot's message m_q was queued before this send: its landing says nothing about the edit.
        opts.beforeDispatch?.("m_q", { fold: true });
        throw Object.assign(new Error("connection closed before T3 answered"), { outcomeUnknown: true });
      };
      fake.backend.turns.landing = async () => ({ landed: "queued", runId: "run_3" });
      const fold = () => send({ values: { bot: BOT_ID, thread: "th_1", prompt: "And the docs.", key: "fold-1" }, flags: { fold: true }, lists: {} });
      await assert.rejects(fold(), /connection closed/);
      await assert.rejects(fold(), (e) => e.code === "command-key-unfinished");
    }));
});

describe("send --fold and its --key", () => {
  it("is part of what the key stands for: a retry that adds --fold is another command (command-key-reused)", () =>
    inHome(async () => {
      const once = (flags) => send({ values: { bot: BOT_ID, thread: "th_1", prompt: "Same text", key: "k-fold" }, flags, lists: {} });
      await once({});
      await assert.rejects(once({ fold: true }), (e) => e.code === "command-key-reused");
    }));
});
