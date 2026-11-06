// A launch retried with --key after a first launch that had none (lib/state/command-keys.js: adopt). The recorded
// failure: a first `launch` without a key made its thread but the bot lost its output; the bot retried with a key, the
// retry failed with `worktree-missing` (T3 didn't know the project yet: the first command was still adding it), which
// freed the key, and a second retry with the same key plus --repo-path claimed it afresh and made a second thread.
// The backend failures (fake T3) and the local key store are tested apart: the store alone must keep the first
// result and replay it, whatever the backend does.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  KEYS_MAX,
  KEY_PENDING_MS,
  LAUNCHES_MAX,
  LAUNCH_ADOPT_MS,
  adoptLaunch,
  claimKey,
  dropKey,
  failKey,
  finishKey,
  launchIntent,
  markKeyUnknown,
  noteKey,
  readKey,
  recordLaunch,
} from "../lib/state/command-keys.js";
import { BACKEND_ENV, registerBackend } from "../lib/backend/index.js";
import { commandKeysPath } from "../lib/paths.js";
import { run as launch } from "../lib/cli/commands/launch.js";
import { setBotName } from "../lib/state/bots.js";
import { listThreads } from "../lib/state/thread-store.js";
import { withHome } from "./cli-env.js";
import { BOT_ID } from "./fixtures.js";

const T0 = Date.parse("2026-10-23T09:00:00.000Z");
const fresh = () => ({ file: path.join(mkdtempSync(path.join(tmpdir(), "gd-adopt-")), "command-keys.json") });

describe("durable local result keys: a launch without --key, adopted by a retry with one", () => {
  const intent = launchIntent("Review the MCP", "Review it.", []);
  const req = (key, digest = "d1") => ({ bot: "CoreBot", key, command: "launch", digest, intent });

  it("a finished launch without a key is replayed to a new key, and kept under it", () => {
    let now = T0;
    const deps = { ...fresh(), now: () => now };
    const anon = recordLaunch({ bot: "CoreBot", intent }, deps);
    noteKey("CoreBot", anon, { threadId: "th_1" }, deps);
    finishKey("CoreBot", anon, { ok: true, threadId: "th_1" }, deps);
    assert.deepEqual(claimKey(req("k1"), deps), { replay: { ok: true, threadId: "th_1" } });
    // Kept under the key: past the adoption window the key still replays it, and other content under it is refused.
    now += LAUNCH_ADOPT_MS + 1;
    assert.deepEqual(claimKey(req("k1"), deps), { replay: { ok: true, threadId: "th_1" } });
    assert.throws(() => claimKey(req("k1", "d2"), deps), (e) => e.code === "command-key-reused");
  });

  it("one still running makes the retry wait; one whose process is gone makes it look at the thread it made", () => {
    let now = T0;
    let alive = true;
    const deps = { ...fresh(), now: () => now, pid: 4242, isAlive: () => alive };
    const anon = recordLaunch({ bot: "CoreBot", intent }, deps);
    assert.equal(claimKey(req("k1"), deps).waiting.at, new Date(T0).toISOString());
    noteKey("CoreBot", anon, { threadId: "th_1" }, deps);
    alive = false;
    const { unsure } = claimKey(req("k1"), deps);
    assert.deepEqual([unsure.anon, unsure.threadId], [true, "th_1"]);
    // So is one older than the pending window, process or not.
    alive = true;
    now += KEY_PENDING_MS + 1;
    assert.equal(claimKey(req("k1"), deps).unsure.threadId, "th_1");
  });

  it("a key that waited on a launch stays bound to it: never claimed afresh, never another launch's", () => {
    let now = T0;
    const deps = { ...fresh(), now: () => now, pid: 4242, isAlive: () => true };
    const anon = recordLaunch({ bot: "CoreBot", intent }, deps);
    assert.ok(claimKey(req("k1"), deps).waiting);
    // It finishes: the key gets its result, though a newer launch with the same intent finished since.
    finishKey("CoreBot", anon, { ok: true, threadId: "th_1" }, deps);
    now += 1000;
    finishKey("CoreBot", recordLaunch({ bot: "CoreBot", intent }, deps), { ok: true, threadId: "th_2" }, deps);
    assert.deepEqual(claimKey(req("k1"), deps), { replay: { ok: true, threadId: "th_1" } });
  });

  it("a key bound to a launch that finished keeps its result after that launch's record expires or is pushed out", () => {
    let now = T0;
    const deps = { ...fresh(), now: () => now, pid: 4242, isAlive: () => true };
    const anon = recordLaunch({ bot: "CoreBot", intent }, deps);
    assert.ok(claimKey(req("k1"), deps).waiting);
    finishKey("CoreBot", anon, { ok: true, threadId: "th_1" }, deps);
    // Pushed out by the cap on launches without a key, before the key was retried.
    for (let i = 0; i < LAUNCHES_MAX + 1; i++) {
      now += 1;
      finishKey("CoreBot", recordLaunch({ bot: "CoreBot", intent: launchIntent(`t${i}`, "p", []) }, deps), { ok: true }, deps);
    }
    assert.equal(readKey("CoreBot", anon, deps), null, "the launch's record is gone");
    assert.deepEqual(claimKey(req("k1"), deps), { replay: { ok: true, threadId: "th_1" } });
    // Expired: the same.
    const anon2 = recordLaunch({ bot: "CoreBot", intent: launchIntent("Other", "q", []) }, deps);
    const req2 = { ...req("k2"), intent: launchIntent("Other", "q", []) };
    assert.ok(claimKey(req2, deps).waiting);
    finishKey("CoreBot", anon2, { ok: true, threadId: "th_2" }, deps);
    now += LAUNCH_ADOPT_MS + 1;
    assert.deepEqual(claimKey(req2, deps), { replay: { ok: true, threadId: "th_2" } });
  });

  it("a thread the launch noted after the key was bound to it is kept when the launch's record expires", () => {
    let now = T0;
    let alive = true;
    const deps = { ...fresh(), now: () => now, pid: 4242, isAlive: () => alive };
    const anon = recordLaunch({ bot: "CoreBot", intent }, deps);
    assert.equal(claimKey(req("k1"), deps).waiting.threadId, undefined);
    noteKey("CoreBot", anon, { threadId: "th_1" }, deps);
    alive = false;
    now += LAUNCH_ADOPT_MS + 1;
    assert.equal(claimKey(req("k1"), deps).unsure.threadId, "th_1");
  });

  it("a key bound to a launch that stopped part way stays unsure after that launch's record expires", () => {
    let now = T0;
    const deps = { ...fresh(), now: () => now, pid: 4242, isAlive: () => false };
    const anon = recordLaunch({ bot: "CoreBot", intent }, deps);
    noteKey("CoreBot", anon, { threadId: "th_1" }, deps);
    assert.equal(claimKey(req("k1"), deps).unsure.threadId, "th_1");
    now += LAUNCH_ADOPT_MS + 1;
    const again = claimKey(req("k1"), deps);
    assert.deepEqual([again.claimed, again.unsure?.threadId], [undefined, "th_1"], "not claimed afresh");
    // A failure of the retry that got it doesn't free it either.
    dropKey("CoreBot", "k1", deps);
    assert.equal(claimKey(req("k1"), deps).unsure.threadId, "th_1");
  });

  it("launches without a key never push a key's saved result out of the store", () => {
    const deps = { ...fresh(), now: () => T0 };
    const sendReq = { bot: "CoreBot", key: "s1", command: "send", digest: "d" };
    claimKey(sendReq, deps);
    finishKey("CoreBot", "s1", { ok: true, messageId: "m1" }, deps);
    for (let i = 0; i < LAUNCHES_MAX + KEYS_MAX + 5; i++) {
      finishKey("CoreBot", recordLaunch({ bot: "CoreBot", intent: launchIntent(`t${i}`, "p", []) }, deps), { ok: true }, deps);
    }
    assert.deepEqual(claimKey(sendReq, deps), { replay: { ok: true, messageId: "m1" } });
  });

  it("only the same bot, title, prompt and attachments within the window count; launches without keys are never refused", () => {
    let now = T0;
    const deps = { ...fresh(), now: () => now };
    for (let i = 0; i < 2; i++, now += 1000) finishKey("CoreBot", recordLaunch({ bot: "CoreBot", intent }, deps), { ok: true, threadId: `th_${i}` }, deps);
    assert.deepEqual(claimKey({ ...req("other"), intent: launchIntent("Review the MCP", "Review it again.", []) }, deps), { claimed: true });
    assert.deepEqual(claimKey({ ...req("k1"), bot: "GuideBot" }, deps), { claimed: true });
    // The latest of two is the one replayed.
    assert.deepEqual(claimKey(req("k2"), deps).replay.threadId, "th_1");
    now += LAUNCH_ADOPT_MS + 1;
    assert.deepEqual(claimKey(req("k3"), deps), { claimed: true });
    // A key never adopts another key's launch: only a launch without one.
    finishKey("CoreBot", "k3", { ok: true, threadId: "th_9" }, deps);
    assert.deepEqual(claimKey(req("k4"), deps), { claimed: true });
  });

  it("a launch without a key that failed before its thread existed is dropped: the retry with a key runs", () => {
    const deps = { ...fresh(), now: () => T0 };
    const anon = recordLaunch({ bot: "CoreBot", intent }, deps);
    failKey("CoreBot", anon, new Error("worktree-missing"), deps);
    assert.deepEqual(claimKey(req("k1"), deps), { claimed: true });
  });

  it("one that began after the key was claimed is adopted just before the thread is made", () => {
    const deps = { ...fresh(), now: () => T0 };
    assert.deepEqual(claimKey(req("k1"), deps), { claimed: true });
    assert.deepEqual(adoptLaunch(req("k1"), deps), {});
    const anon = recordLaunch({ bot: "CoreBot", intent }, deps);
    assert.ok(adoptLaunch(req("k1"), deps).waiting);
    // Bound to it: the pending claim became a link a failure of this attempt can't drop.
    dropKey("CoreBot", "k1", deps);
    assert.ok(claimKey(req("k1"), deps).waiting);
    finishKey("CoreBot", anon, { ok: true, threadId: "th_1" }, deps);
    assert.deepEqual(claimKey(req("k1"), deps), { replay: { ok: true, threadId: "th_1" } });
  });

  it("a saved result is final: a later attempt's failure, unknown outcome or other result never changes it", () => {
    const deps = { ...fresh(), now: () => T0 };
    claimKey(req("k1"), deps);
    finishKey("CoreBot", "k1", { ok: true, threadId: "th_1" }, deps);
    dropKey("CoreBot", "k1", deps);
    markKeyUnknown("CoreBot", "k1", deps);
    failKey("CoreBot", "k1", Object.assign(new Error("lost"), { outcomeUnknown: true }), deps);
    finishKey("CoreBot", "k1", { ok: true, threadId: "th_2" }, deps);
    noteKey("CoreBot", "k1", { threadId: "th_2" }, deps);
    assert.deepEqual(claimKey(req("k1"), deps), { replay: { ok: true, threadId: "th_1" } });
  });
});

/**
 * A fake T3: `known` lists the projects it knows (a project not added yet has no folder: `worktree-missing`), `prepare`
 * makes a worktree and may run `onPrepare` while it does (another command running meanwhile), `launch` makes a thread.
 */
function fakeT3() {
  const known = [];
  const calls = [];
  const hooks = { onPrepare: null };
  let n = 0;
  const backend = {
    name: "fake-t3",
    connect: async () => ({}),
    threads: {
      list: async () => [],
      get: async () => null,
      snapshot: async () => ({}),
      resolveId: async (_s, id) => id,
      owns: () => false,
    },
    projects: {
      list: async () => known.map((p) => ({ ...p })),
      add: async () => ({}),
    },
    worktrees: {
      prepare: async (_s, opts) => {
        const wt = `/Users/me/Projects/app-wt-CoreBot-${++n}`;
        calls.push(["prepare", opts.repoPath, wt]);
        const hook = hooks.onPrepare;
        hooks.onPrepare = null;
        if (hook) await hook();
        return { path: wt, branch: `feature/bot-${n}`, base: "origin/main", baseSha: "a".repeat(40), headSha: "a".repeat(40), fastForwarded: false };
      },
      holders: async () => ({ holders: [], checked: true }),
    },
    turns: {
      launchOptions: () => ({ required: ["project"] }),
      launch: async (_s, spec) => {
        const threadId = `th_${calls.filter((c) => c[0] === "launch").length + 1}`;
        calls.push(["launch", threadId, spec.workspace.path]);
        return { threadId, resumed: false, attachments: [], projectId: "proj_1", workspaceStrategy: { type: "existing_worktree" }, branch: spec.workspace.branch, messageId: `msg_${threadId}` };
      },
      send: async () => ({}),
      landing: async () => ({ landed: "started" }),
      wait: async () => ({}),
    },
    models: {
      validate: (_s, args) => ({ modelSelection: { model: args.model }, warnings: [] }),
      instanceOf: async () => null,
      set: async () => ({}),
    },
  };
  return { backend, known, calls, hooks, launches: () => calls.filter((c) => c[0] === "launch") };
}

describe("T3 backend failures around the recorded sequence (fake T3)", () => {
  const inHome = async (fn) => {
    const home = mkdtempSync(path.join(tmpdir(), "gd-adopt-cli-"));
    const t3 = fakeT3();
    const unregister = registerBackend(t3.backend);
    try {
      return await withHome(home, async () => {
        process.env[BACKEND_ENV] = "fake-t3";
        setBotName(BOT_ID, "CoreBot");
        return fn(t3);
      });
    } finally {
      unregister();
      rmSync(home, { recursive: true, force: true });
    }
  };
  // The flags of the recorded launch; the second retry added --repo-path.
  const first = { bot: BOT_ID, project: "App", model: "m1", title: "MCP efficiency review", prompt: "Review the MCP." };
  const flags = { worktree: true };
  const keyed = { ...first, key: "mcp-efficiency-20261106" };
  const repaired = { ...keyed, "repo-path": "/Users/me/Projects/app" };
  const addProject = (t3) => t3.known.push({ id: "proj_1", title: "App", workspaceRoot: "/Users/me/Projects/app" });

  it("the recorded order: first launch without a key, retry fails worktree-missing, retry with --repo-path replays the first", () =>
    inHome(async (t3) => {
      // Retry 1 ran while T3 didn't know the project yet: a real failure, reported, and its key freed (nothing sent).
      await assert.rejects(launch({ values: keyed, flags, lists: {} }), (e) => e.code === "worktree-missing");
      assert.equal(readKey(BOT_ID, keyed.key), null);
      addProject(t3);
      // The first launch (no key) makes its thread; its output is lost. Retry 2 starts while it prepares: it waits.
      let waited;
      t3.hooks.onPrepare = async () => {
        waited = await launch({ values: repaired, flags, lists: {} }).catch((e) => e);
      };
      const lost = await launch({ values: first, flags, lists: {} });
      assert.equal(waited.code, "command-key-running");
      // Retried again once the first is done: its output, no second thread, no second worktree.
      const out = await launch({ values: repaired, flags, lists: {} });
      assert.deepEqual([out.ok, out.replayed, out.threadId], [true, true, lost.threadId]);
      assert.equal(t3.launches().length, 1, "one thread");
      assert.equal(t3.calls.filter((c) => c[0] === "prepare").length, 1, "one worktree");
      assert.deepEqual(listThreads({ bot: BOT_ID }).map((r) => r.threadId), [lost.threadId]);
      // And again under the same key: the same output.
      assert.equal((await launch({ values: repaired, flags, lists: {} })).threadId, lost.threadId);
    }));

  it("the race: the first launch begins after the retry claimed its key, and finishes while the retry prepares", () =>
    inHome(async (t3) => {
      addProject(t3);
      let lost;
      t3.hooks.onPrepare = async () => {
        lost = await launch({ values: first, flags, lists: {} });
      };
      const out = await launch({ values: repaired, flags, lists: {} });
      assert.deepEqual([out.replayed, out.threadId], [true, lost.threadId]);
      assert.equal(out.unusedWorktree.worktreePath, "/Users/me/Projects/app-wt-CoreBot-1", "the retry's own worktree, left unused, is named");
      assert.equal(t3.launches().length, 1, "one thread");
      const again = await launch({ values: repaired, flags, lists: {} });
      assert.deepEqual([again.replayed, again.threadId, again.unusedWorktree], [true, lost.threadId, undefined]);
    }));

  it("the race, later: the first launch runs while the retry connects to T3, just before it would make its thread", () =>
    inHome(async (t3) => {
      addProject(t3);
      const connect = t3.backend.connect;
      let lost = null;
      let connects = 0;
      // A local launch connects only after its key is claimed, right before it makes its thread: the first launch
      // (with no key) runs from start to end in that moment.
      t3.backend.connect = async (...args) => {
        if (++connects === 1) lost = await launch({ values: first, flags: {}, lists: {} });
        return connect(...args);
      };
      const out = await launch({ values: keyed, flags: {}, lists: {} });
      assert.deepEqual([out.replayed, out.threadId], [true, lost.threadId]);
      assert.equal(t3.launches().length, 1, "one thread");
    }));

  it("a launch without a key that T3 refused leaves nothing to adopt: the retry with a key launches", () =>
    inHome(async (t3) => {
      addProject(t3);
      const launchOk = t3.backend.turns.launch;
      t3.backend.turns.launch = async () => {
        throw new Error("T3 refused the thread");
      };
      await assert.rejects(launch({ values: first, flags, lists: {} }), /T3 refused/);
      t3.backend.turns.launch = launchOk;
      const out = await launch({ values: repaired, flags, lists: {} });
      assert.deepEqual([out.ok, out.replayed, out.threadId], [true, undefined, "th_1"]);
    }));

  it("a launch without a key whose answer T3 lost makes the retry look, never launch again", () =>
    inHome(async (t3) => {
      addProject(t3);
      t3.backend.turns.launch = async () => {
        throw Object.assign(new Error("the connection dropped"), { outcomeUnknown: true });
      };
      await assert.rejects(launch({ values: first, flags, lists: {} }), /connection dropped/);
      await assert.rejects(launch({ values: repaired, flags, lists: {} }), (e) => e.code === "command-key-unfinished" && /without a key/.test(e.message));
    }));

  it("a launch without a key whose record can't be written still launches and prints its output", () =>
    inHome(async (t3) => {
      addProject(t3);
      // The key store can't be written at all (a folder where its file goes).
      const store = commandKeysPath();
      mkdirSync(store, { recursive: true });
      const out = await launch({ values: first, flags, lists: {} });
      assert.deepEqual([out.ok, out.threadId], [true, "th_1"]);
      rmSync(store, { recursive: true, force: true });
      // Written when it began, then unwritable for its thread and result: the same.
      t3.hooks.onPrepare = async () => {
        rmSync(store, { force: true });
        mkdirSync(store);
      };
      const again = await launch({ values: first, flags, lists: {} });
      assert.deepEqual([again.ok, again.threadId], [true, "th_2"]);
    }));

  it("two launches without a key still make two threads", () =>
    inHome(async (t3) => {
      addProject(t3);
      const a = await launch({ values: first, flags, lists: {} });
      const b = await launch({ values: first, flags, lists: {} });
      assert.notEqual(a.threadId, b.threadId);
      assert.equal(t3.launches().length, 2);
    }));
});
