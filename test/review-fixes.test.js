import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { breakStaleLock, withFileLock } from "../lib/json-store.js";
import { setBotNotifyConfig } from "../lib/notify-config.js";
import { updateTakeover } from "../lib/takeover.js";
import { redactSecrets } from "../lib/output.js";
import { createWatcherCore, RESEND_FIRST_MS } from "../lib/watcher-core.js";

const tmp = () => mkdtempSync(path.join(tmpdir(), "t3bot-review-"));

describe("lock file", () => {
  it("a breaker that judged an old lock stale never removes the fresh lock taken since", () => {
    const lock = path.join(tmp(), "x.json.lock");
    writeFileSync(lock, "999:fresh", "utf8"); // the stale one ("999:old") was released and re-taken
    breakStaleLock(lock, "999:old");
    assert.equal(readFileSync(lock, "utf8"), "999:fresh");
    breakStaleLock(lock, "999:fresh");
    assert.throws(() => readFileSync(lock), /ENOENT/, "the lock it judged stale is removed");
  });

  it("takes over at once from a holder whose process is gone, and times out on a lock it can't inspect", () => {
    const dir = tmp();
    const file = path.join(dir, "y.json");
    writeFileSync(`${file}.lock`, "424242:abc", "utf8");
    const old = new Date(Date.now() - 2000);
    process.getBuiltinModule("node:fs").utimesSync(`${file}.lock`, old, old);
    assert.equal(withFileLock(file, () => "ok", { lockWaitMs: 200, pidAlive: () => false }), "ok");
    // A "lock" that is a directory: unreadable, never removable. Must give up, not spin.
    const other = path.join(dir, "z.json");
    mkdirSync(`${other}.lock`);
    const started = Date.now();
    assert.throws(() => withFileLock(other, () => 1, { lockWaitMs: 100 }), /locked by another t3bot process/);
    assert.ok(Date.now() - started < 5000);
  });
});

describe("updates refuse to replace a file they can't parse", () => {
  it("notify.json keeps its bots and takeover.json its pauses", () => {
    const dir = tmp();
    const configFile = path.join(dir, "notify.json");
    writeFileSync(configFile, '{"bots": {"CoreBot": {"url": "https://x", ', "utf8");
    assert.throws(
      () => setBotNotifyConfig("ScribeBot", { url: "https://hooks.example/y", key: "Bearer k", header: "Authorization" }, { configFile, secureSecretFile: () => {} }),
      /not valid JSON/,
    );
    assert.match(readFileSync(configFile, "utf8"), /CoreBot/);
    const takeoverFile = path.join(dir, "takeover.json");
    writeFileSync(takeoverFile, '{"threads": {"t1": ', "utf8");
    assert.throws(() => updateTakeover("t2", () => ({ state: "paused" }), { takeoverFile }), /not valid JSON/);
    assert.equal(readFileSync(takeoverFile, "utf8"), '{"threads": {"t1": ');
  });
});

describe("redaction", () => {
  it("hides bare hex and letters-only random keys", () => {
    for (const key of ["0123456789abcdef0123456789abcdef", "QwErTyUiOpAsDfGhJkLzXcVbNmQwErTy"]) {
      assert.equal(redactSecrets(`failed with ${key}`), "failed with [redacted]");
    }
    assert.equal(redactSecrets("OrchestrationV2DispatchCommandError"), "OrchestrationV2DispatchCommandError");
  });
});

const at = (ms) => new Date(Date.parse("2026-10-21T08:00:00.000Z") + ms).toISOString();
const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};
const shell = (o = {}) => ({ id: "a", projectId: "p", title: "T", status: "completed", latestRunId: "r6", activeRunId: null, latestRunCompletedAt: at(0), pendingRuntimeRequest: null, ...o });

function setup() {
  const clock = { now: Date.parse(at(0)) };
  const posts = [];
  const timers = [];
  const env = { runs: [], readAt: null, hold: null, onPost: null };
  const state = { createdAt: "2026-10-21T07:00:00.000Z", threads: {} };
  const core = createWatcherCore({
    state,
    persist: () => {},
    readTracked: () => [{ bot: "CoreBot", threadId: "a" }],
    readConfig: () => ({ bots: { CoreBot: { url: "https://x", key: "k", header: "Authorization" } } }),
    post: async (_e, payload) => {
      posts.push(payload);
      env.onPost?.(payload);
      if (env.hold) await env.hold;
      return { ok: true, status: 200, attempts: 1 };
    },
    log: () => {},
    now: () => clock.now,
    later: (ms, fn) => timers.push({ due: clock.now + ms, fn }),
    fetchProjection: async () => ({ runs: env.runs, messages: [] }),
    readSent: () => ({ messages: new Map(), requests: new Map() }),
    lastReadAt: () => env.readAt,
    readTakeovers: () => ({ threads: {} }),
    updateTakeover: () => null,
  });
  const tick = async (ms) => {
    clock.now += ms;
    for (const t of timers.splice(0)) {
      if (t.due <= clock.now) t.fn();
      else timers.push(t);
    }
    await flush();
  };
  return { core, posts, env, state, clock, tick };
}

describe("watcher review fixes", () => {
  it("a watcher that first sees a queued follow-up still sends the earlier run's end", async () => {
    const { core, posts, env } = setup();
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [shell({ status: "queued", latestRunId: "run:x:ordinal:8", activeRunId: "run:x:ordinal:7", latestRunCompletedAt: null })] });
    await core.evaluate();
    env.runs = [{ id: "run:x:ordinal:7", status: "completed", completedAt: at(5) }];
    core.applyStreamValues([{ kind: "thread.updated", sequence: 2, thread: shell({ latestRunId: "run:x:ordinal:8", latestRunCompletedAt: at(9) }) }]);
    await core.evaluate();
    await flush();
    assert.deepEqual(posts.map((p) => p.at), [at(5), at(9)]);
  });

  it("a question in the still-running earlier run gets through while a follow-up is queued", async () => {
    const { core, posts } = setup();
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [shell({ status: "running", latestRunId: "r7", activeRunId: "r7", latestRunCompletedAt: null })] });
    await core.evaluate();
    core.applyStreamValues([{ kind: "thread.updated", sequence: 2, thread: shell({ status: "queued", latestRunId: "r8", activeRunId: "r7", latestRunCompletedAt: null, pendingRuntimeRequest: { id: "q1", kind: "user_input", createdAt: at(3) } }) }]);
    await core.evaluate();
    assert.deepEqual(posts.map((p) => p.status), ["question-pending"]);
  });

  it("keeps a hidden run that hasn't started yet and sends its end once it has one", async () => {
    const { core, posts, env, tick } = setup();
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [shell({ status: "running", latestRunId: "r7", activeRunId: "r7", latestRunCompletedAt: null })] });
    await core.evaluate();
    // r8 then r9 queued behind r7: r8 drops out of view as the latest while still queued.
    core.applyStreamValues([{ kind: "thread.updated", sequence: 2, thread: shell({ status: "queued", latestRunId: "r8", activeRunId: "r7", latestRunCompletedAt: null }) }]);
    core.applyStreamValues([{ kind: "thread.updated", sequence: 3, thread: shell({ status: "queued", latestRunId: "r9", activeRunId: "r7", latestRunCompletedAt: null }) }]);
    env.runs = [
      { id: "r7", status: "completed", completedAt: at(10) },
      { id: "r8", status: "queued" },
    ];
    core.applyStreamValues([{ kind: "thread.updated", sequence: 4, thread: shell({ status: "queued", latestRunId: "r9", activeRunId: null, latestRunCompletedAt: null }) }]);
    await core.evaluate();
    await flush();
    assert.deepEqual(posts.map((p) => p.at), [at(10)], "r7 sent; r8 not ended yet");
    for (let i = 0; i < 3; i++) {
      await core.evaluate(); // r8 is looked up while still queued
      await flush();
    }
    core.applyStreamValues([{ kind: "thread.updated", sequence: 5, thread: shell({ status: "queued", latestRunId: "r9", activeRunId: "r8", latestRunCompletedAt: null }) }]);
    env.runs = [...env.runs.slice(0, 1), { id: "r8", status: "failed", completedAt: at(20) }];
    core.applyStreamValues([{ kind: "thread.updated", sequence: 6, thread: shell({ status: "running", latestRunId: "r9", activeRunId: "r9", latestRunCompletedAt: null }) }]);
    await core.evaluate();
    await tick(0);
    assert.deepEqual(posts.map((p) => [p.status, p.at]), [["completed", at(10)], ["failed", at(20)]]);
  });

  it("a read while the wake's POST is still open stops the re-sends", async () => {
    const { core, posts, env, tick, clock } = setup();
    let release;
    env.hold = new Promise((r) => (release = r));
    env.onPost = () => {
      clock.now += 2000;
      env.readAt = new Date(clock.now).toISOString(); // the bot reads before the webhook call returns
      clock.now += 3000;
    };
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [shell()] });
    const done = core.evaluate();
    await flush();
    release();
    await done;
    env.hold = null;
    env.onPost = null;
    await tick(RESEND_FIRST_MS * 3);
    await core.evaluate();
    assert.equal(posts.length, 1);
  });

  it("a read between planning a re-send and its POST cancels it", async () => {
    const { core, posts, env, tick, clock } = setup();
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [shell()] });
    await core.evaluate();
    await tick(RESEND_FIRST_MS);
    const p = core.evaluate(); // planned now; the POST runs a microtask later
    env.readAt = new Date(clock.now).toISOString();
    await p;
    assert.equal(posts.length, 1);
  });

  it("a state reached during a re-send is sent after it, once and in order", async () => {
    const { core, posts, env, tick } = setup();
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [shell({ status: "running", latestRunId: "r1", activeRunId: "r1", latestRunCompletedAt: null, pendingRuntimeRequest: { id: "q1", kind: "user_input", createdAt: at(0) } })] });
    await core.evaluate();
    assert.deepEqual(posts.map((p) => p.status), ["question-pending"]);
    await tick(RESEND_FIRST_MS);
    let release;
    env.hold = new Promise((r) => (release = r));
    const resending = core.evaluate();
    await flush();
    // During the re-send: r1 completes (queued behind the re-send), then r2 starts.
    core.applyStreamValues([{ kind: "thread.updated", sequence: 2, thread: shell({ latestRunId: "r1", latestRunCompletedAt: at(RESEND_FIRST_MS + 1) }) }]);
    await flush();
    core.applyStreamValues([{ kind: "thread.updated", sequence: 3, thread: shell({ status: "running", latestRunId: "r2", activeRunId: "r2", latestRunCompletedAt: null }) }]);
    env.hold = null;
    release();
    await resending;
    await flush();
    core.applyStreamValues([{ kind: "thread.updated", sequence: 4, thread: shell({ latestRunId: "r2", latestRunCompletedAt: at(RESEND_FIRST_MS + 9) }) }]);
    await core.evaluate();
    await flush();
    assert.deepEqual(
      posts.map((p) => `${p.status}${p.resend ? `#${p.resend}` : ""}@${p.at === at(RESEND_FIRST_MS + 9) ? "r2" : p.at === at(RESEND_FIRST_MS + 1) ? "r1" : "-"}`),
      ["question-pending@-", "question-pending#1@-", "completed@r1", "completed@r2"],
    );
  });
});
