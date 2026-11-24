import { afterEach, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { createPersist } from "../lib/watcher/core/persist.js";
import { createHoldTimes } from "../lib/watcher/core/hold-times.js";
import { createWatcherCore, PERSIST_COALESCE_MS } from "../lib/watcher/core/index.js";
import { flushStateOnExit } from "../lib/watcher/supervisor.js";
import { DEFAULT_STALL_MS } from "../lib/wake/derive.js";
import { DEFAULT_WORKTREE_STALL_MS } from "../lib/watcher/core/constants.js";

/** A persist over a counting write, on the fake clock. */
function setup({ owns = () => true, coalesceMs } = {}) {
  const writes = [];
  const logs = [];
  const p = createPersist({ persist: () => writes.push(1), ownsState: () => owns(), coalesceMs, log: (event) => logs.push(event) });
  return { p, writes, logs };
}

describe("watcher core: state-file writes (persist.js), on fake timers", () => {
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
  afterEach(() => mock.timers.reset());

  it("writes once per burst of changes, after the coalesce window", () => {
    const { p, writes } = setup();
    for (let i = 0; i < 50; i++) p.schedulePersist();
    mock.timers.tick(PERSIST_COALESCE_MS - 1);
    assert.equal(writes.length, 0, "still gathering");
    for (let i = 0; i < 50; i++) p.schedulePersist();
    mock.timers.tick(1);
    assert.equal(writes.length, 1, "the whole burst is one write");
    mock.timers.tick(PERSIST_COALESCE_MS * 10);
    assert.equal(writes.length, 1, "nothing more without a change");
    p.schedulePersist();
    mock.timers.tick(PERSIST_COALESCE_MS);
    assert.equal(writes.length, 2, "the next burst is the next write");
  });

  it("reads a coalesceMs function on each burst", () => {
    let ms = 1_000;
    const writes = [];
    const p = createPersist({ persist: () => writes.push(1), coalesceMs: () => ms, log: () => {} });
    p.schedulePersist();
    mock.timers.tick(1_000);
    assert.equal(writes.length, 1);
    ms = 5_000;
    p.schedulePersist();
    mock.timers.tick(4_999);
    assert.equal(writes.length, 1);
    mock.timers.tick(1);
    assert.equal(writes.length, 2);
  });

  it("takes its window from coalesceMs", () => {
    const { p, writes } = setup({ coalesceMs: 60_000 });
    p.schedulePersist();
    mock.timers.tick(59_999);
    assert.equal(writes.length, 0);
    mock.timers.tick(1);
    assert.equal(writes.length, 1);
  });

  it("skips a gathered write once another watcher owns the file, but still writes a persistNow", () => {
    let owner = true;
    const { p, writes, logs } = setup({ owns: () => owner });
    p.schedulePersist();
    owner = false;
    mock.timers.tick(PERSIST_COALESCE_MS);
    assert.equal(writes.length, 0, "the successor's file is left alone");
    assert.deepEqual(logs, ["state-write-skipped-not-owner"]);
    p.schedulePersist();
    p.flushPersist();
    assert.equal(writes.length, 0, "a flush is a gathered write too");
    assert.equal(logs.length, 2);
    p.persistNow();
    assert.equal(writes.length, 1, "a recorded wake is written whoever owns the file");
  });

  it("persistNow writes at once and cancels what was gathered", () => {
    const { p, writes } = setup();
    p.schedulePersist();
    assert.equal(p.persistNow(), 1, "returns what the write returns");
    mock.timers.tick(PERSIST_COALESCE_MS * 2);
    assert.equal(writes.length, 1, "no second write for the same burst");
  });

  it("flushes what is pending on exit, through the watcher's exit hook, and nothing when nothing is", async () => {
    const state = { createdAt: "2026-01-01T00:00:00.000Z", threads: {} };
    const writes = [];
    const core = createWatcherCore({
      state, baseline: true, persistCoalesceMs: 60_000,
      persist: () => writes.push(JSON.stringify(state)),
      readTracked: () => [], readConfig: () => ({ bots: {} }), post: async () => ({ ok: true }), log: () => {},
    });
    const before = process.listeners("exit");
    const remove = flushStateOnExit(core);
    const onExit = process.listeners("exit").find((l) => !before.includes(l));
    try {
      core.applyHttpSnapshot({ threads: [] });
      await core.evaluate();
      assert.equal(writes.length, 0, "still gathered");
      onExit();
      assert.equal(writes.length, 1, "the exit wrote it");
      onExit();
      assert.equal(writes.length, 1, "nothing pending: nothing written");
      mock.timers.tick(60_000);
      assert.equal(writes.length, 1, "the flushed timer never fires");
    } finally {
      remove();
    }
  });
});

describe("watcher core: hold times (hold-times.js)", () => {
  it("uses a fixed value from deps, read on each call", () => {
    const deps = { stallMs: 5_000 };
    const h = createHoldTimes(deps);
    assert.equal(h.stallMsFor(undefined), 5_000);
    deps.stallMs = 7_000;
    assert.equal(h.stallMsFor(undefined), 7_000);
  });

  it("otherwise reads env over notify.json, else the default", () => {
    const h = createHoldTimes({ env: { GROKBOT_DISPATCHER_STALL_MINUTES: "3" } });
    assert.equal(h.stallMsFor({ stallMinutes: 9 }), 3 * 60_000);
    assert.equal(createHoldTimes({}).stallMsFor({ stallMinutes: 9 }), 9 * 60_000);
    assert.equal(createHoldTimes({}).stallMsFor(undefined), DEFAULT_STALL_MS);
    assert.equal(createHoldTimes({}).worktreeStallMsFor({ worktreeStallMinutes: 5 }), 5 * 60_000);
    assert.equal(createHoldTimes({}).worktreeStallMsFor(undefined), DEFAULT_WORKTREE_STALL_MS);
  });

  it("routes each hold time to its own deps key and resolver", () => {
    const fixed = createHoldTimes({ stallMs: 1, jobHoldMs: 2, monitorHoldMs: 3, worktreeStallMs: 4, groupHoldMs: 5 });
    assert.deepEqual(
      [fixed.stallMsFor(), fixed.jobHoldMsFor(), fixed.monitorHoldMsFor(), fixed.worktreeStallMsFor(), fixed.groupHoldMsFor()],
      [1, 2, 3, 4, 5],
    );
    const env = {
      GROKBOT_DISPATCHER_STALL_MINUTES: "2",
      GROKBOT_DISPATCHER_JOB_HOLD_MINUTES: "3",
      GROKBOT_DISPATCHER_MONITOR_HOLD_MINUTES: "4",
      GROKBOT_DISPATCHER_WORKTREE_STALL_MINUTES: "5",
      GROKBOT_DISPATCHER_GROUP_HOLD_MINUTES: "6",
    };
    const fromEnv = createHoldTimes({ env });
    assert.deepEqual(
      [fromEnv.stallMsFor(), fromEnv.jobHoldMsFor(), fromEnv.monitorHoldMsFor(), fromEnv.worktreeStallMsFor(), fromEnv.groupHoldMsFor()],
      [2, 3, 4, 5, 6].map((m) => m * 60_000),
    );
    const config = { stallMinutes: 7, jobHoldMinutes: 8, monitorHoldMinutes: 9, worktreeStallMinutes: 10, groupHoldMinutes: 11 };
    const fromConfig = createHoldTimes({});
    assert.deepEqual(
      [fromConfig.stallMsFor(config), fromConfig.jobHoldMsFor(config), fromConfig.monitorHoldMsFor(config), fromConfig.worktreeStallMsFor(config), fromConfig.groupHoldMsFor(config)],
      [7, 8, 9, 10, 11].map((m) => m * 60_000),
    );
  });
});
