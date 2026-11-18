// Over 400 lines: regression tests for fixes found in review, one suite per area (locks, parse refusals, redaction, the watcher); each is small and standalone.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { breakStaleLock, withFileLock } from "../lib/json-store.js";
import { setBotNotifyConfig } from "../lib/state/notify-config.js";
import { updateTakeover } from "../lib/state/takeover-store.js";
import { redactSecrets } from "../lib/redact.js";
import { readNotifyState, writeNotifyState } from "../lib/state/notify-state-store.js";
import { settledSection, upsertThread } from "../lib/state/thread-store.js";
import { settledWriter } from "../lib/watcher/lane.js";
import { createWatcherCore, RESEND_FIRST_MS } from "../lib/watcher/core/index.js";

const tmp = () => mkdtempSync(path.join(tmpdir(), "gd-review-"));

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
    assert.throws(() => withFileLock(other, () => 1, { lockWaitMs: 100 }), /locked by another grokbot-dispatcher process/);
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

/**
 * With `file`: the state is read from and written to that state file, and the Settled section kept in the thread
 * store in its folder, as the real watcher does.
 */
const storeOf = (file) => ({ dir: path.dirname(file) });

function setup(saved, { file } = {}) {
  const clock = { now: Date.parse(at(0)) };
  const posts = [];
  const timers = [];
  const env = { runs: [], readAt: null, hold: null, onPost: null };
  const state = file ? readNotifyState({ stateFile: file }).state : (saved ?? { createdAt: "2026-10-21T07:00:00.000Z", threads: {} });
  if (file && !state.createdAt) state.createdAt = "2026-10-21T07:00:00.000Z";
  // The Settled section in the thread store next to the state file, as the lane keeps it.
  if (file) upsertThread({ bot: "CoreBot", threadId: "a", createdAt: at(0) }, storeOf(file));
  const settled = file ? settledSection("t3", storeOf(file)) : { threads: {} };
  const core = createWatcherCore({
    // Today's wake behaviour (every end at once, every unread wake re-sent); the `act` policy has its own tests.
    wakeDefaults: { wakePolicy: "all" },
    state,
    settled,
    persistSettled: file ? settledWriter(settled, { backend: "t3", store: storeOf(file) }) : () => {},
    persist: file ? () => writeNotifyState(state, { stateFile: file }) : () => {},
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
    // The stream's own evaluate started the delivery; it reads the question block first.
    await flush();
    assert.deepEqual(posts.map((p) => p.status), ["question-pending"]);
    // The bot needn't read the thread to know a run is still going and a follow-up waits behind it.
    assert.deepEqual([posts[0].running, posts[0].queued], [true, true]);
  });

  it("a long run that keeps going behind a follow-up cancelled unstarted wakes once, for its completion", async () => {
    // Seen live: run 2 kept going while follow-ups queued behind it were cancelled before they started
    // (the last, run 5, used to be sent as `cancelled`); then run 2 resumed and finished.
    const { core, posts, env, tick } = setup();
    const r2 = "run:x:ordinal:2";
    const r5 = "run:x:ordinal:5";
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [shell({ status: "running", latestRunId: r2, activeRunId: r2, latestRunCompletedAt: null })] });
    await core.evaluate();
    env.runs = [{ id: r2, status: "running" }];
    // Interrupted: the queued follow-up is cancelled and nothing shows as running. Run 2's end is still to
    // come, so the cancel is no wake of its own.
    core.applyStreamValues([{ kind: "thread.updated", sequence: 2, thread: shell({ status: "cancelled", latestRunId: r5, activeRunId: null, latestRunCompletedAt: at(60_000) }) }]);
    await core.evaluate();
    await tick(0);
    assert.deepEqual(posts, []);
    // Run 2 resumes by itself and finishes.
    core.applyStreamValues([{ kind: "thread.updated", sequence: 3, thread: shell({ status: "cancelled", latestRunId: r5, activeRunId: r2, latestRunCompletedAt: at(60_000) }) }]);
    await core.evaluate();
    env.runs = [{ id: r2, status: "completed", completedAt: at(10 * 60_000) }];
    core.applyStreamValues([{ kind: "thread.updated", sequence: 4, thread: shell({ status: "cancelled", latestRunId: r5, activeRunId: null, latestRunCompletedAt: at(60_000) }) }]);
    await core.evaluate();
    await tick(0);
    await core.evaluate();
    await tick(0);
    assert.deepEqual(posts.map((p) => [p.status, p.at]), [["completed", at(10 * 60_000)]]);
    // Nothing more goes out for either run.
    await tick(10 * 60_000);
    await core.evaluate();
    await tick(0);
    assert.equal(posts.length, 1);
  });

  describe("a completion next to later follow-ups cancelled before they started (thread f00dcafe)", () => {
    const r9 = "run:x:ordinal:9";
    const r10 = "run:x:ordinal:10";
    const r11 = "run:x:ordinal:11";
    /** Run 9 runs; follow-ups 10 and 11 are queued behind it and cancelled unstarted (neither is a wake: run 9's end is to come). */
    async function cancelledFollowUps({ core, posts, env, tick }) {
      core.applyHttpSnapshot({ snapshotSequence: 1, threads: [shell({ status: "running", latestRunId: r9, activeRunId: r9, latestRunStartedAt: at(0), latestRunCompletedAt: null })] });
      await core.evaluate();
      env.runs = [{ id: r9, status: "running" }];
      core.applyStreamValues([{ kind: "thread.updated", sequence: 2, thread: shell({ status: "cancelled", latestRunId: r10, activeRunId: null, latestRunStartedAt: null, latestRunCompletedAt: at(60_000) }) }]);
      await core.evaluate();
      await tick(0);
      core.applyStreamValues([{ kind: "thread.updated", sequence: 3, thread: shell({ status: "cancelled", latestRunId: r11, activeRunId: null, latestRunStartedAt: null, latestRunCompletedAt: at(120_000) }) }]);
      await core.evaluate();
      await tick(0);
      assert.deepEqual(posts, []);
    }
    const finish = async ({ core, env, tick }, completedAt) => {
      core.applyStreamValues([{ kind: "thread.updated", sequence: 4, thread: shell({ status: "cancelled", latestRunId: r11, activeRunId: r9, latestRunStartedAt: null, latestRunCompletedAt: at(120_000) }) }]);
      await core.evaluate();
      env.runs = [{ id: r9, status: "completed", completedAt }];
      core.applyStreamValues([{ kind: "thread.updated", sequence: 5, thread: shell({ status: "cancelled", latestRunId: r11, activeRunId: null, latestRunStartedAt: null, latestRunCompletedAt: at(120_000) }) }]);
      for (let i = 0; i < 3; i++) {
        await core.evaluate();
        await tick(0);
      }
    };

    it("run 9's completion goes out, and the thread's recorded state is the completion, not the cancel", async () => {
      const s = setup();
      await cancelledFollowUps(s);
      await finish(s, at(30 * 60_000));
      assert.deepEqual(s.posts.map((p) => [p.status, p.at]), [["completed", at(30 * 60_000)]]);
      assert.equal(s.state.threads.a.key, `completed:${r9}`);
      assert.equal(s.state.threads.a.status, "completed");
      assert.equal(s.state.threads.a.covers, `cancelled:${r11}`);
      // Neither the cancel nor the completion goes out again (the bot read the thread, so no re-send either).
      s.env.readAt = at(31 * 60_000);
      await s.tick(30 * 60_000);
      await s.core.evaluate();
      await s.tick(0);
      assert.equal(s.posts.length, 1);
    });

    it("also when run 9 ended between the cancels (an unstarted run never supersedes a completion)", async () => {
      const s = setup();
      await cancelledFollowUps(s);
      await finish(s, at(90_000));
      assert.deepEqual(s.posts.map((p) => p.status), ["completed"]);
      assert.equal(s.state.threads.a.key, `completed:${r9}`);
    });

    /**
     * Run 9 goes on behind the cancelled follow-ups, the watcher hears from T3 until minute 5 and stops,
     * then run 9 completes at minute 30 while no watcher runs. The next watcher reads the same state file.
     */
    async function restartAfterRun9Ends(settledAt) {
      const file = path.join(tmp(), "notify-state.json");
      const s = setup(null, { file });
      await cancelledFollowUps(s);
      s.core.applyStreamValues([{ kind: "thread.updated", sequence: 4, thread: shell({ status: "cancelled", latestRunId: r11, activeRunId: r9, latestRunStartedAt: null, latestRunCompletedAt: at(120_000) }) }]);
      await s.core.evaluate();
      s.clock.now = Date.parse(at(5 * 60_000));
      s.core.applyStreamValues([{ kind: "thread.updated", sequence: 5, thread: shell({ status: "cancelled", latestRunId: r11, activeRunId: r9, latestRunStartedAt: null, latestRunCompletedAt: at(120_000) }) }]);
      await s.core.evaluate();
      s.core.flushPersist(); // the watcher stops: its exit writes what is still pending
      const saved = readNotifyState({ stateFile: file }).state;
      assert.deepEqual(saved.hiddenRuns, { a: [r9] }, "the state file keeps the run still in flight");
      assert.equal(saved.lastSeenAt, at(5 * 60_000));
      const next = setup(null, { file });
      next.clock.now = Date.parse(at(60 * 60_000));
      next.env.readAt = at(5 * 60_000); // the bot read the thread
      next.env.runs = [{ id: r9, status: "completed", completedAt: at(30 * 60_000) }];
      next.core.applyHttpSnapshot({
        snapshotSequence: 1,
        threads: [shell({ status: "cancelled", latestRunId: r11, activeRunId: null, latestRunStartedAt: null, latestRunCompletedAt: at(120_000), ...(settledAt ? { settledAt } : {}) })],
      });
      for (let i = 0; i < 3; i++) {
        await next.core.evaluate();
        await next.tick(0);
      }
      next.core.flushPersist();
      return { next, file };
    }

    it("run 9 finishing while no watcher runs still wakes the bot after the restart (through the state file)", async () => {
      const { next, file } = await restartAfterRun9Ends();
      assert.deepEqual(next.posts.map((p) => [p.status, p.at]), [["completed", at(30 * 60_000)]]);
      const after = readNotifyState({ stateFile: file }).state;
      assert.equal(after.threads.a.key, `completed:${r9}`);
      assert.equal(after.hiddenRuns, undefined, "looked up: no longer kept");
    });

    it("also when the thread was settled before the restart: run 9's completion is its final wake", async () => {
      const { next, file } = await restartAfterRun9Ends(at(40 * 60_000));
      assert.deepEqual(next.posts.map((p) => [p.status, p.at, p.final]), [["completed", at(30 * 60_000), true]]);
      const after = readNotifyState({ stateFile: file }).state;
      assert.equal(after.finalWatch, undefined, "the final wake is decided");
      // Settled and nothing left to do: moved to the Settled section, its last wake with it.
      assert.equal(after.threads.a, undefined);
      assert.equal(settledSection("t3", storeOf(file)).threads.a.record.key, `completed:${r9}`);
      // Nothing more goes out for it.
      await next.tick(30 * 60_000);
      await next.core.evaluate();
      await next.tick(0);
      assert.equal(next.posts.length, 1);
    });

    /**
     * The watcher last sees run 9 running as the latest run and stops at minute 5. While no watcher runs,
     * follow-ups 10 and 11 are queued and cancelled before they start, and run 9 completes at minute 30.
     * The next watcher reads the same state file and only sees cancel 11.
     */
    async function restartAfterDowntimeFollowUps(settledAt) {
      const file = path.join(tmp(), "notify-state.json");
      const s = setup(null, { file });
      const running = shell({ status: "running", latestRunId: r9, activeRunId: r9, latestRunStartedAt: at(0), latestRunCompletedAt: null });
      s.core.applyHttpSnapshot({ snapshotSequence: 1, threads: [running] });
      await s.core.evaluate();
      s.clock.now = Date.parse(at(5 * 60_000));
      s.core.applyStreamValues([{ kind: "thread.updated", sequence: 2, thread: running }]);
      await s.core.evaluate();
      s.core.flushPersist(); // the watcher stops: its exit writes what is still pending
      const saved = readNotifyState({ stateFile: file }).state;
      assert.deepEqual(saved.busyRuns, { a: r9 }, "the state file keeps the run last seen busy");
      assert.equal(saved.hiddenRuns, undefined, "nothing hidden yet");
      assert.equal(saved.lastSeenAt, at(5 * 60_000));
      const next = setup(null, { file });
      next.clock.now = Date.parse(at(60 * 60_000));
      next.env.runs = [{ id: r9, status: "completed", completedAt: at(30 * 60_000) }];
      next.core.applyHttpSnapshot({
        snapshotSequence: 1,
        threads: [shell({ status: "cancelled", latestRunId: r11, activeRunId: null, latestRunStartedAt: null, latestRunCompletedAt: at(12 * 60_000), ...(settledAt ? { settledAt } : {}) })],
      });
      for (let i = 0; i < 3; i++) {
        await next.core.evaluate();
        await next.tick(0);
      }
      next.core.flushPersist();
      return { next, file };
    }

    it("a run replaced by follow-ups while no watcher ran still sends its completion after the restart (through the state file)", async () => {
      const { next, file } = await restartAfterDowntimeFollowUps();
      assert.deepEqual(next.posts.map((p) => [p.status, p.at]), [["completed", at(30 * 60_000)]]);
      const after = readNotifyState({ stateFile: file }).state;
      assert.equal(after.threads.a.key, `completed:${r9}`);
      assert.equal(after.threads.a.covers, `cancelled:${r11}`);
      assert.equal(after.hiddenRuns, undefined, "looked up: no longer kept");
      assert.equal(after.busyRuns, undefined, "nothing busy any more");
    });

    it("also when the thread settled meanwhile: run 9's completion is its final wake, once", async () => {
      const { next, file } = await restartAfterDowntimeFollowUps(at(40 * 60_000));
      assert.deepEqual(next.posts.map((p) => [p.status, p.at, p.final]), [["completed", at(30 * 60_000), true]]);
      const after = readNotifyState({ stateFile: file }).state;
      assert.equal(after.finalWatch, undefined, "the final wake is decided");
      // Settled and nothing left to do: moved to the Settled section, its last wake with it.
      assert.equal(after.threads.a, undefined);
      assert.equal(settledSection("t3", storeOf(file)).threads.a.record.key, `completed:${r9}`);
      await next.tick(30 * 60_000);
      await next.core.evaluate();
      await next.tick(0);
      assert.equal(next.posts.length, 1);
    });

    it("a follow-up cancelled unstarted after run 9 completed is covered too (it supersedes nothing)", async () => {
      const { core, posts, env, state, tick } = setup();
      core.applyHttpSnapshot({ snapshotSequence: 1, threads: [shell({ status: "running", latestRunId: r9, activeRunId: r9, latestRunStartedAt: at(0), latestRunCompletedAt: null })] });
      await core.evaluate();
      env.runs = [{ id: r9, status: "running" }];
      core.applyStreamValues([{ kind: "thread.updated", sequence: 2, thread: shell({ status: "cancelled", latestRunId: r10, activeRunId: r9, latestRunStartedAt: null, latestRunCompletedAt: at(60_000) }) }]);
      await core.evaluate();
      await tick(0);
      assert.deepEqual(posts, [], "run 9 still runs");
      // Run 9 completes at minute 30; follow-up 11, queued meanwhile, is cancelled unstarted at minute 31.
      env.runs = [{ id: r9, status: "completed", completedAt: at(30 * 60_000) }];
      core.applyStreamValues([{ kind: "thread.updated", sequence: 3, thread: shell({ status: "cancelled", latestRunId: r11, activeRunId: null, latestRunStartedAt: null, latestRunCompletedAt: at(31 * 60_000) }) }]);
      for (let i = 0; i < 4; i++) {
        await core.evaluate();
        await tick(0);
      }
      assert.deepEqual(posts.map((p) => p.status), ["completed"]);
      assert.equal(state.threads.a.key, `completed:${r9}`);
      assert.equal(state.threads.a.covers, `cancelled:${r11}`);
    });

    it("a follow-up cancelled unstarted while run 9 runs never wakes, also with a newer follow-up queued; run 9's end does, once", async () => {
      const { core, posts, env, state, tick } = setup();
      core.applyHttpSnapshot({ snapshotSequence: 1, threads: [shell({ status: "running", latestRunId: r9, activeRunId: r9, latestRunStartedAt: at(0), latestRunCompletedAt: null })] });
      await core.evaluate();
      env.runs = [{ id: r9, status: "running" }];
      // Follow-up 10 is cancelled before it started, then follow-up 11 is queued behind run 9.
      core.applyStreamValues([{ kind: "thread.updated", sequence: 2, thread: shell({ status: "cancelled", latestRunId: r10, activeRunId: r9, latestRunStartedAt: null, latestRunCompletedAt: at(60_000) }) }]);
      await core.evaluate();
      await tick(0);
      core.applyStreamValues([{ kind: "thread.updated", sequence: 3, thread: shell({ status: "queued", latestRunId: r11, activeRunId: r9, latestRunStartedAt: null, latestRunCompletedAt: null }) }]);
      await core.evaluate();
      await tick(0);
      assert.deepEqual(posts, []);
      // Run 9 completes at 90s and follow-up 11 starts.
      env.runs = [{ id: r9, status: "completed", completedAt: at(90_000) }];
      core.applyStreamValues([{ kind: "thread.updated", sequence: 4, thread: shell({ status: "running", latestRunId: r11, activeRunId: r11, latestRunStartedAt: at(100_000), latestRunCompletedAt: null }) }]);
      for (let i = 0; i < 4; i++) {
        await core.evaluate();
        await tick(0);
      }
      assert.deepEqual(posts.map((p) => [p.status, p.at]), [["completed", at(90_000)]]);
      assert.equal(state.threads.a.key, `completed:${r9}`);
    });

    it("a third follow-up cancelled unstarted before run 9 ends is covered too: the thread ends on the completion", async () => {
      const { core, posts, env, state, tick } = setup();
      core.applyHttpSnapshot({ snapshotSequence: 1, threads: [shell({ status: "running", latestRunId: r9, activeRunId: r9, latestRunStartedAt: at(0), latestRunCompletedAt: null })] });
      await core.evaluate();
      env.runs = [{ id: r9, status: "running" }];
      // Follow-up 10 is queued behind run 9 and cancelled before it started: no wake, run 9 still runs.
      core.applyStreamValues([{ kind: "thread.updated", sequence: 2, thread: shell({ status: "cancelled", latestRunId: r10, activeRunId: r9, latestRunStartedAt: null, latestRunCompletedAt: at(60_000) }) }]);
      await core.evaluate();
      await tick(0);
      assert.deepEqual(posts, []);
      // Follow-up 11 the same, then run 9 ends; both show in the same update.
      env.runs = [{ id: r9, status: "completed", completedAt: at(30 * 60_000) }];
      core.applyStreamValues([{ kind: "thread.updated", sequence: 3, thread: shell({ status: "cancelled", latestRunId: r11, activeRunId: null, latestRunStartedAt: null, latestRunCompletedAt: at(20 * 60_000) }) }]);
      for (let i = 0; i < 4; i++) {
        await core.evaluate();
        await tick(0);
      }
      assert.deepEqual(posts.map((p) => p.status), ["completed"]);
      assert.equal(state.threads.a.key, `completed:${r9}`);
      assert.equal(state.threads.a.covers, `cancelled:${r11}`);
    });
  });

  it("a hidden run that ended before a later run's state went out is still dropped", async () => {
    const { core, posts, env, tick } = setup();
    const r2 = "run:x:ordinal:2";
    const r5 = "run:x:ordinal:5";
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [shell({ status: "running", latestRunId: r2, activeRunId: r2, latestRunCompletedAt: null })] });
    await core.evaluate();
    env.runs = [{ id: r2, status: "running" }];
    await tick(2 * 60_000);
    // Run 5 started (it ran, then was cancelled): a later turn of its own, unlike a queued follow-up cancelled unstarted.
    core.applyStreamValues([
      { kind: "thread.updated", sequence: 2, thread: shell({ status: "cancelled", latestRunId: r5, activeRunId: null, latestRunStartedAt: at(40_000), latestRunCompletedAt: at(60_000) }) },
    ]);
    await core.evaluate();
    await tick(0);
    // The projection only now shows run 2's end, which came before run 5's wake.
    env.runs = [{ id: r2, status: "completed", completedAt: at(30_000) }];
    await tick(60_000);
    await core.evaluate();
    await tick(0);
    assert.deepEqual(posts.map((p) => p.status), ["cancelled"]);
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
    // During the re-send: r1 completes (queued behind the re-send); once it is out, r2 starts.
    core.applyStreamValues([{ kind: "thread.updated", sequence: 2, thread: shell({ latestRunId: "r1", latestRunCompletedAt: at(RESEND_FIRST_MS + 1) }) }]);
    await flush();
    env.hold = null;
    release();
    await resending;
    await flush();
    core.applyStreamValues([{ kind: "thread.updated", sequence: 3, thread: shell({ status: "running", latestRunId: "r2", activeRunId: "r2", latestRunCompletedAt: null }) }]);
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
