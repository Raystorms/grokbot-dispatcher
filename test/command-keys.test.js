// `--key` on send and launch (lib/state/command-keys.js): a retry with the same key replays the first attempt's
// output instead of sending again; other content under it is refused; an attempt whose outcome is unknown makes the
// retry look first.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  KEY_PENDING_MS,
  KEY_TTL_MS,
  KEYS_MAX,
  attachmentsDigest,
  claimKey,
  commandDigest,
  dropKey,
  finishKey,
  markKeyUnknown,
  noteKey,
  parseCommandKey,
  readKey,
} from "../lib/state/command-keys.js";
import { BACKEND_ENV, registerBackend } from "../lib/backend/index.js";
import { run as send } from "../lib/cli/commands/send.js";
import { run as launch } from "../lib/cli/commands/launch.js";
import { setBotName } from "../lib/state/bots.js";
import { getThread, upsertThread } from "../lib/state/thread-store.js";
import { withHome } from "./cli-env.js";
import { BOT_ID } from "./fixtures.js";

const fresh = () => ({ file: path.join(mkdtempSync(path.join(tmpdir(), "gd-keys-")), "command-keys.json") });
const T0 = Date.parse("2026-10-23T09:00:00.000Z");

describe("command keys", () => {
  it("takes plain keys and refuses the rest", () => {
    assert.equal(parseCommandKey(" fix-tests:2 "), "fix-tests:2");
    for (const bad of ["", "-x", "a b", "x".repeat(101)]) assert.throws(() => parseCommandKey(bad), /Invalid --key/);
  });

  it("claims once, replays the result, and refuses the key for other content or another command", () => {
    const deps = { ...fresh(), now: () => T0 };
    const digest = commandDigest("send", "th_1", "Run the tests");
    assert.deepEqual(claimKey({ bot: "CoreBot", key: "k1", command: "send", digest }, deps), { claimed: true });
    finishKey("CoreBot", "k1", { ok: true, messageId: "m1", landed: "started" }, deps);
    // The same bot under another case, same key and content: the first output.
    assert.deepEqual(claimKey({ bot: "corebot", key: "k1", command: "send", digest }, deps), { replay: { ok: true, messageId: "m1", landed: "started" } });
    assert.throws(() => claimKey({ bot: "CoreBot", key: "k1", command: "send", digest: commandDigest("send", "th_1", "Other") }, deps), (e) => e.code === "command-key-reused");
    assert.throws(() => claimKey({ bot: "CoreBot", key: "k1", command: "launch", digest }, deps), (e) => e.code === "command-key-reused" && /\(send\)/.test(e.message));
    // Keys are per bot.
    assert.deepEqual(claimKey({ bot: "GuideBot", key: "k1", command: "send", digest }, deps), { claimed: true });
  });

  it("a running attempt refuses a retry; a stale or unknown one hands the retry what it noted; only a pending one is dropped", () => {
    let now = T0;
    const deps = { ...fresh(), now: () => now };
    const req = { bot: "CoreBot", key: "k2", command: "send", digest: "d" };
    claimKey(req, deps);
    noteKey("CoreBot", "k2", { messageId: "m9" }, deps);
    assert.throws(() => claimKey(req, deps), (e) => e.code === "command-key-running" && /still running/.test(e.message));
    now += KEY_PENDING_MS + 1;
    assert.deepEqual(claimKey(req, deps).unsure.messageId, "m9");
    markKeyUnknown("CoreBot", "k2", deps);
    assert.equal(claimKey(req, deps).unsure.state, "unknown");
    // An outcome that may have gone out is never freed for a second attempt.
    dropKey("CoreBot", "k2", deps);
    assert.equal(readKey("CoreBot", "k2", deps).state, "unknown");
    const other = { ...req, key: "k2b" };
    claimKey(other, deps);
    dropKey("CoreBot", "k2b", deps);
    assert.equal(readKey("CoreBot", "k2b", deps), null);
    assert.deepEqual(claimKey(other, deps), { claimed: true });
  });

  it("a pending key whose process is gone is not taken for one still running", () => {
    const deps = { ...fresh(), now: () => T0, pid: 4242 };
    const req = { bot: "CoreBot", key: "k4", command: "send", digest: "d" };
    claimKey(req, deps);
    noteKey("CoreBot", "k4", { messageId: "m4" }, deps);
    assert.throws(() => claimKey(req, { ...deps, isAlive: () => true }), (e) => e.code === "command-key-running");
    assert.equal(claimKey(req, { ...deps, isAlive: (pid) => pid !== 4242 }).unsure.messageId, "m4");
  });

  it("past the cap the oldest finished keys go, never one still pending", () => {
    let now = T0;
    const deps = { ...fresh(), now: () => now, isAlive: () => true };
    claimKey({ bot: "CoreBot", key: "slow", command: "launch", digest: "d" }, deps);
    for (let i = 0; i < KEYS_MAX + 5; i++) {
      now += 1000;
      claimKey({ bot: "CoreBot", key: `k${i}`, command: "send", digest: "d" }, deps);
      finishKey("CoreBot", `k${i}`, { ok: true }, deps);
    }
    assert.equal(readKey("CoreBot", "slow", deps).state, "pending");
    assert.equal(readKey("CoreBot", "k0", deps), null);
    finishKey("CoreBot", "slow", { ok: true, threadId: "th_1" }, deps);
    assert.deepEqual(readKey("CoreBot", "slow", deps).result, { ok: true, threadId: "th_1" }, "its result was kept to replay");
  });

  it("unfinished keys past the cap are all kept until they expire", () => {
    let now = T0;
    const deps = { ...fresh(), now: () => now, isAlive: () => false };
    for (let i = 0; i < KEYS_MAX + 3; i++) {
      now += 1000;
      claimKey({ bot: "CoreBot", key: `p${i}`, command: "send", digest: "d" }, deps);
    }
    assert.equal(readKey("CoreBot", "p0", deps).state, "pending");
    now += KEY_TTL_MS;
    claimKey({ bot: "CoreBot", key: "fresh", command: "send", digest: "d" }, deps);
    assert.equal(readKey("CoreBot", "p0", deps), null);
  });

  it("attachments count by path and content: the same name and size with other bytes is other content", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-keys-att-"));
    const file = path.join(dir, "report.txt");
    writeFileSync(file, "aaaa");
    const first = commandDigest("send", "th_1", "See attached", attachmentsDigest([{ path: file, name: "report.txt", sizeBytes: 4 }]));
    writeFileSync(file, "bbbb");
    const second = commandDigest("send", "th_1", "See attached", attachmentsDigest([{ path: file, name: "report.txt", sizeBytes: 4 }]));
    assert.notEqual(first, second);
    rmSync(dir, { recursive: true, force: true });
  });

  it("keys expire after a week", () => {
    let now = T0;
    const deps = { ...fresh(), now: () => now };
    const req = { bot: "CoreBot", key: "k3", command: "send", digest: "d" };
    claimKey(req, deps);
    finishKey("CoreBot", "k3", { ok: true }, deps);
    now += KEY_TTL_MS + 1;
    assert.deepEqual(claimKey(req, deps), { claimed: true });
  });
});

/** A stand-in backend whose connect, send and landing fail on cue; `calls` lists what reached it. */
function keyedBackend() {
  const fail = { connect: false, send: false, landing: false };
  const calls = [];
  const boom = (what) => {
    const e = new Error(`${what} failed`);
    if (what === "send") e.outcomeUnknown = true;
    return e;
  };
  const backend = {
    name: "keyed",
    connect: async () => {
      if (fail.connect) throw boom("connect");
      return {};
    },
    threads: {
      list: async () => [],
      get: async () => null,
      snapshot: async () => ({}),
      resolveId: async (_session, id) => id,
      owns: () => false,
    },
    turns: {
      launchOptions: () => ({ required: [] }),
      launch: async (_session, spec) => {
        calls.push(["launch", spec.title]);
        return { threadId: "th_new", resumed: false, attachments: [], projectId: null, workspaceStrategy: null, branch: null, messageId: "msg_l" };
      },
      send: async (_session, _threadId, _text, opts) => {
        calls.push(["send"]);
        opts.beforeDispatch?.("msg_1");
        if (fail.send) throw boom("send");
        return { messageId: "msg_1" };
      },
      landing: async () => {
        calls.push(["landing"]);
        if (fail.landing) throw boom("landing");
        return { landed: "started" };
      },
      wait: async () => ({}),
    },
    models: {
      validate: (_session, args) => ({ modelSelection: { model: args.model }, warnings: [] }),
      instanceOf: async () => null,
      set: async () => ({}),
    },
  };
  return { backend, fail, calls };
}

describe("command keys through send and launch", () => {
  const inHome = async (fn) => {
    const home = mkdtempSync(path.join(tmpdir(), "gd-keys-cli-"));
    const fake = keyedBackend();
    const unregister = registerBackend(fake.backend);
    try {
      return await withHome(home, async () => {
        process.env[BACKEND_ENV] = "keyed";
        setBotName(BOT_ID, "CoreBot");
        upsertThread({ bot: BOT_ID, threadId: "th_1", backend: "keyed", title: "CoreBot · Fix", createdAt: new Date().toISOString() });
        return fn(fake);
      });
    } finally {
      unregister();
      rmSync(home, { recursive: true, force: true });
    }
  };
  const sendWith = (key) => send({ values: { bot: BOT_ID, thread: "th_1", prompt: "Run the tests", key }, flags: {}, lists: {} });

  it("a connect that fails sent nothing: the key is free for the retry", () =>
    inHome(async (fake) => {
      fake.fail.connect = true;
      await assert.rejects(sendWith("k1"), /connect failed/);
      assert.equal(readKey(BOT_ID, "k1"), null);
      fake.fail.connect = false;
      const out = await sendWith("k1");
      assert.deepEqual([out.ok, out.replayed, out.landed], [true, undefined, "started"]);
      assert.deepEqual(fake.calls.map((c) => c[0]), ["send", "landing"]);
    }));

  it("a landing read that fails after the message went out: the retry looks where it landed at once", () =>
    inHome(async (fake) => {
      fake.fail.landing = true;
      await assert.rejects(sendWith("k2"), /landing failed/);
      assert.equal(readKey(BOT_ID, "k2").state, "unknown");
      fake.fail.landing = false;
      const out = await sendWith("k2");
      assert.deepEqual([out.ok, out.replayed, out.messageId, out.landed], [true, true, "msg_1", "started"]);
      assert.deepEqual(fake.calls.map((c) => c[0]), ["send", "landing", "landing"], "sent once");
    }));

  it("a launch retry replays though the bot's display name changed in between", () =>
    inHome(async (fake) => {
      const values = { bot: BOT_ID, model: "m1", title: "Fix the build", prompt: "Fix it.", key: "l2" };
      await launch({ values, flags: {}, lists: {} });
      setBotName(BOT_ID, "GuideBot");
      const again = await launch({ values, flags: {}, lists: {} });
      assert.deepEqual([again.replayed, again.threadId], [true, "th_new"]);
      assert.equal(fake.calls.length, 1);
    }));

  it("launch --no-pause runs the thread with both thresholds off; a bare --force does too, unless a threshold or --keep-pause is given", () =>
    inHome(async (fake) => {
      const base = { bot: BOT_ID, model: "m1", prompt: "Fix it." };
      const run = (title, values, flags) => launch({ values: { ...base, title, ...values }, flags, lists: {} });
      const pauseOf = (out) => [out.pauseAt, out.pauseAtWeekly, out.noPause];
      // The thread record is what the watcher judges it by.
      const stored = () => {
        const rec = getThread("th_new");
        return [rec.pauseAt, rec.pauseAtWeekly];
      };
      assert.deepEqual(pauseOf(await run("A", {}, { "no-pause": true })), [null, null, "flag"]);
      assert.deepEqual(stored(), [null, null]);
      assert.deepEqual(pauseOf(await run("B", {}, { force: true })), [null, null, "force"]);
      assert.deepEqual(stored(), [null, null]);
      assert.deepEqual(pauseOf(await run("C", { "pause-at": "5" }, { force: true })), [5, undefined, undefined], "its own 5-hour one; the weekly one from the next level down");
      assert.deepEqual(pauseOf(await run("D", {}, { force: true, "keep-pause": true })), [undefined, undefined, undefined]);
      assert.deepEqual(pauseOf(await run("E", {}, {})), [undefined, undefined, undefined]);
      await assert.rejects(run("F", { "pause-at": "5" }, { "no-pause": true }), /--no-pause turns off both pause thresholds: leave out --pause-at/);
      assert.equal(fake.calls.length, 5, "the refused one made nothing");
    }));

  it("a launch retry with or without --no-pause or --keep-pause is another launch", () =>
    inHome(async (fake) => {
      const values = { bot: BOT_ID, model: "m1", title: "Fix the build", prompt: "Fix it.", key: "np1" };
      await launch({ values, flags: { force: true }, lists: {} });
      assert.equal((await launch({ values, flags: { force: true }, lists: {} })).replayed, true);
      // --force alone and --force --no-pause run the same, but are given differently.
      for (const flags of [{ force: true, "no-pause": true }, { force: true, "keep-pause": true }, {}]) {
        await assert.rejects(launch({ values, flags, lists: {} }), (e) => e.code === "command-key-reused", JSON.stringify(flags));
      }
      assert.equal(fake.calls.length, 1);
    }));

  it("a launch retry with another --group or --effort is refused, not replayed", () =>
    inHome(async (fake) => {
      const values = { bot: BOT_ID, model: "m1", title: "Fix the build", prompt: "Fix it.", key: "l1", group: "ship" };
      const first = await launch({ values, flags: {}, lists: {} });
      assert.equal(first.ok, true);
      const again = await launch({ values, flags: {}, lists: {} });
      assert.equal(again.replayed, true);
      for (const changed of [{ group: "ship2" }, { effort: "high" }, { "pause-at": "10" }, { "pause-at-weekly": "3" }]) {
        await assert.rejects(launch({ values: { ...values, ...changed }, flags: {}, lists: {} }), (e) => e.code === "command-key-reused", JSON.stringify(changed));
      }
      assert.deepEqual(fake.calls.map((c) => c[0]), ["launch"]);
    }));
});
