import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createWatcherCore } from "../lib/watcher/core/index.js";
import { applyHookEvent, sessionShellThread, SESSION_PROMPT_COUNTS_MAX } from "../lib/sessions/session-feed.js";
import { findSession, markSessionArchived, readSessionRegistry, recordSession, updateSessions } from "../lib/state/session-registry.js";
import { listThreads, settleThreads, upsertThread } from "../lib/state/thread-store.js";
import { threadCounts } from "../lib/watcher/supervisor.js";
import { withHome } from "./cli-env.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const T_DONE = "2026-10-21T08:00:00.000Z";
const DONE_MS = Date.parse(T_DONE);
const at = (ms) => new Date(DONE_MS + ms).toISOString();

const shell = (id, o = {}) => ({
  id,
  projectId: "proj_1",
  title: `T ${id}`,
  status: "completed",
  latestRunId: `run_${id}_1`,
  activeRunId: null,
  latestRunStartedAt: at(-5 * MIN),
  latestRunCompletedAt: T_DONE,
  pendingRuntimeRequest: null,
  settledAt: null,
  ...o,
});

/** A core on a fake clock with its Settled section in memory; `writes` counts the section's writes. */
function setup({ tracked = ["a"], storeSettled = {}, reopened = {}, state: given, settled: givenSettled, onPersist = () => {}, onPersistSettled = () => {}, ownsState } = {}) {
  const clock = { now: DONE_MS + 10_000 };
  const posts = [];
  const logs = [];
  const timers = [];
  const state = given ?? { createdAt: "2026-10-21T07:00:00.000Z", threads: {} };
  const settled = givenSettled ?? { threads: {} };
  const writes = { settled: 0 };
  const core = createWatcherCore({
    wakeDefaults: { wakePolicy: "all" },
    state,
    settled,
    persistSettled: () => {
      writes.settled++;
      return onPersistSettled(settled);
    },
    persist: () => onPersist(state),
    ...(ownsState ? { ownsState } : {}),
    readTracked: () => tracked.map((threadId) => ({ bot: "CoreBot", threadId, ...(storeSettled[threadId] ? { settled: true, settledAt: storeSettled[threadId] } : {}), ...(reopened[threadId] ? { reopenedAt: reopened[threadId] } : {}) })),
    readConfig: () => ({ bots: { CoreBot: { url: "https://x", key: "k", header: "Authorization" } } }),
    post: async (_e, payload) => {
      posts.push(payload);
      return { ok: true, status: 200, attempts: 1 };
    },
    log: (event, fields) => logs.push({ event, ...fields }),
    now: () => clock.now,
    later: (ms, fn) => timers.push({ due: clock.now + ms, fn }),
    fetchResultProjection: async () => ({ runs: [], visibleTurnItems: [], checkpoints: [] }),
    headCommit: async () => null,
  });
  const flush = async () => {
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  };
  // Two evaluations: a wake's settle-window entry is cleared on the pass after it is recorded, and a thread moves
  // to the Settled section only once nothing is left for it.
  const pass = async () => {
    await core.evaluate();
    await flush();
    await core.evaluate();
    await flush();
  };
  return { core, posts, logs, state, settled, writes, clock, pass };
}

describe("the Settled section", () => {
  it("a settled thread moves there with its last wake, gets nothing more, and comes back when unsettled", async () => {
    const s = setup();
    s.core.applyHttpSnapshot({ threads: [shell("a")] });
    await s.pass();
    assert.deepEqual(s.posts.map((p) => p.status), ["completed"]);
    assert.ok(s.state.threads.a.payload, "an active thread's record keeps its payload (re-sends use it)");

    s.core.applyHttpSnapshot({ threads: [shell("a", { settledAt: at(MIN) })] });
    await s.pass();
    assert.equal(s.state.threads.a, undefined, "out of the active state");
    const entry = s.settled.threads.a;
    assert.equal(entry.bot, "CoreBot");
    assert.equal(entry.record.key, "completed:run_a_1");
    assert.equal(entry.record.payload, undefined, "kept without its payload");
    assert.equal(s.writes.settled, 1);
    assert.deepEqual([s.core.stats.trackedThreads, s.core.stats.activeThreads, s.core.stats.settledThreads], [1, 0, 1]);

    // Unsettled at once: back to the active threads, its last wake restored, so it isn't woken for it again.
    s.core.applyHttpSnapshot({ threads: [shell("a")] });
    await s.pass();
    assert.equal(s.settled.threads.a, undefined);
    assert.equal(s.state.threads.a.key, "completed:run_a_1");
    assert.equal(s.posts.length, 1);
    assert.ok(s.logs.some((l) => l.event === "thread-unsettled" && l.threadId === "a"));

    // Settled again and left for a day: no idle reminder, nothing at all.
    s.core.applyHttpSnapshot({ threads: [shell("a", { settledAt: at(2 * MIN) })] });
    await s.pass();
    s.clock.now += 25 * HOUR;
    await s.pass();
    assert.equal(s.posts.length, 1);

    // The bot reuses it: unsettled with a new run that ends, which wakes as usual.
    s.core.applyHttpSnapshot({ threads: [shell("a", { latestRunId: "run_a_2", latestRunStartedAt: at(25 * HOUR), latestRunCompletedAt: at(25 * HOUR + MIN) })] });
    s.clock.now += 2 * MIN;
    await s.pass();
    assert.deepEqual(s.posts.map((p) => p.status), ["completed", "completed"]);
    assert.equal(s.state.threads.a.key, "completed:run_a_2");
  });

  it("a thread the store settled behind the watcher's back (its backend had deleted it) joins the section, so a running watcher stops tracking it", async () => {
    const storeSettled = { gone: at(MIN), missing: at(2 * MIN), live: at(3 * MIN) };
    const s = setup({ tracked: ["gone", "missing", "live"], storeSettled });
    s.core.applyHttpSnapshot({ threads: [shell("gone", { deletedAt: at(MIN) }), shell("live")] });
    await s.pass();
    assert.deepEqual(Object.keys(s.settled.threads).sort(), ["gone", "missing"], "deleted, and absent from the backend: moved");
    assert.deepEqual([s.settled.threads.gone.settledAt, s.settled.threads.missing.settledAt], [at(MIN), at(2 * MIN)], "settled when the store says");
    assert.deepEqual(s.posts.map((p) => p.threadId), ["live"], "no wake for the moved ones; a live thread is still the backend's to say");
    assert.deepEqual([s.core.stats.activeThreads, s.core.stats.settledThreads], [1, 2]);
    assert.equal(s.writes.settled, 1);
  });

  it("a thread the store settled because T3 has it archived joins the section, stays there while archived, and stays settled when the user unarchives it in the app", async () => {
    const storeSettled = { arch: at(MIN), unarch: at(2 * MIN) };
    const s = setup({ tracked: ["arch", "unarch"], storeSettled });
    s.core.applyHttpSnapshot({ threads: [shell("arch", { archivedAt: at(MIN) }), shell("unarch", { archivedAt: at(MIN) })] });
    await s.pass();
    assert.deepEqual(Object.keys(s.settled.threads).sort(), ["arch", "unarch"], "archived and settled in the store: moved, never settled in T3's own state");
    assert.deepEqual(s.posts, [], "no wake for them");
    // A later snapshot still shows both archived: they stay in the section (not brought back as 'unsettled').
    s.core.applyHttpSnapshot({ threads: [shell("arch", { archivedAt: at(MIN) }), shell("unarch", { archivedAt: at(MIN) })] });
    await s.pass();
    assert.deepEqual(Object.keys(s.settled.threads).sort(), ["arch", "unarch"]);
    // One the user unarchived in the app shows live again: still the user's, so it stays settled and quiet.
    s.core.applyHttpSnapshot({ threads: [shell("arch", { archivedAt: at(MIN) }), shell("unarch")] });
    await s.pass();
    assert.deepEqual(Object.keys(s.settled.threads).sort(), ["arch", "unarch"]);
    assert.deepEqual(s.posts, []);
  });

  it("a settled thread the user types in stays settled: no user-stepped-in wake, no wake for the turn they ran, nothing a day later", async () => {
    const s = setup({ tracked: ["a"], storeSettled: { a: at(MIN) }, settled: { threads: { a: { bot: "CoreBot", settledAt: at(MIN), record: { bot: "CoreBot", key: "completed:run_a_1", status: "completed", at: T_DONE, outcome: "notified" } } } } });
    s.core.applyHttpSnapshot({ threads: [shell("a", { settledAt: at(MIN) })] });
    await s.pass();
    // The user types: T3 unsettles it and runs their turn, which ends.
    s.core.applyHttpSnapshot({ threads: [shell("a", { status: "running", latestRunId: "run_a_2", activeRunId: "run_a_2", latestRunStartedAt: at(2 * MIN), latestRunCompletedAt: null, latestUserMessageAt: at(2 * MIN) })] });
    await s.pass();
    s.core.applyHttpSnapshot({ threads: [shell("a", { latestRunId: "run_a_2", latestRunStartedAt: at(2 * MIN), latestRunCompletedAt: at(3 * MIN), latestUserMessageAt: at(2 * MIN) })] });
    s.clock.now += 5 * MIN;
    await s.pass();
    s.clock.now += 25 * HOUR;
    await s.pass();
    assert.deepEqual(s.posts, []);
    assert.ok(s.settled.threads.a, "still in the Settled section");
    assert.equal(s.logs.filter((l) => l.event === "settled-reopened-by-user").length, 1, "logged once");
    assert.ok(!s.logs.some((l) => l.event === "thread-unsettled"));
  });

  it("a settled thread the bot reopened (send, unsettle, unarchive mark it) comes back and wakes for its next turn", async () => {
    const reopened = {};
    const s = setup({ tracked: ["a"], storeSettled: { a: at(MIN) }, reopened, settled: { threads: { a: { bot: "CoreBot", settledAt: at(MIN), record: { bot: "CoreBot", key: "completed:run_a_1", status: "completed", at: T_DONE, outcome: "notified" } } } } });
    s.core.applyHttpSnapshot({ threads: [shell("a", { settledAt: at(MIN) })] });
    await s.pass();
    reopened.a = at(2 * MIN);
    s.core.applyHttpSnapshot({ threads: [shell("a", { latestRunId: "run_a_2", latestRunStartedAt: at(2 * MIN), latestRunCompletedAt: at(3 * MIN) })] });
    s.clock.now += 5 * MIN;
    await s.pass();
    assert.equal(s.settled.threads.a, undefined);
    assert.ok(s.logs.some((l) => l.event === "thread-unsettled" && l.threadId === "a"));
    assert.deepEqual(s.posts.map((p) => [p.threadId, p.status]), [["a", "completed"]]);
  });

  it("is filled on the first pass after an upgrade, once, and old result blocks leave the state file", async () => {
    const rec = (id) => ({ bot: "CoreBot", key: `completed:run_${id}_1`, status: "completed", at: T_DONE, outcome: "notified", payload: { status: "completed", result: { text: "x".repeat(2000) } } });
    const state = { createdAt: "2026-10-21T07:00:00.000Z", threads: { a: rec("a"), b: rec("b"), c: rec("c") } };
    const first = setup({ tracked: ["a", "b", "c"], state });
    assert.ok(first.logs.some((l) => l.event === "state-results-stripped" && l.records === 3));
    const snap = { threads: [shell("a", { settledAt: at(MIN) }), shell("b", { settledAt: at(MIN) }), shell("c")] };
    first.core.applyHttpSnapshot(snap);
    await first.pass();
    assert.deepEqual(Object.keys(first.settled.threads).sort(), ["a", "b"]);
    assert.deepEqual(Object.keys(state.threads), ["c"]);
    assert.equal(Object.hasOwn(state.threads.c.payload, "result"), false);
    assert.deepEqual(first.posts, []);
    assert.equal(first.writes.settled, 1);

    // A restart on the same files: nothing moves again, nothing is written, nothing is sent.
    const again = setup({ tracked: ["a", "b", "c"], state, settled: first.settled });
    again.core.applyHttpSnapshot(snap);
    await again.pass();
    await again.pass();
    assert.deepEqual(Object.keys(again.settled.threads).sort(), ["a", "b"]);
    assert.equal(again.writes.settled, 0);
    assert.deepEqual(again.posts, []);
  });

  it("a thread still owed its wake moves only once that wake is decided", async () => {
    const s = setup();
    // Ended and settled in the same snapshot (the watcher catches up): settled threads never wake, so it moves.
    s.core.applyHttpSnapshot({ threads: [shell("a", { status: "running", activeRunId: "run_a_1", latestRunCompletedAt: null })] });
    await s.pass();
    assert.equal(s.settled.threads.a, undefined, "busy: stays active");
    s.core.applyHttpSnapshot({ threads: [shell("a")] });
    await s.pass();
    s.core.applyHttpSnapshot({ threads: [shell("a", { settledAt: at(MIN) })] });
    await s.pass();
    assert.deepEqual(s.posts.map((p) => p.status), ["completed"]);
    assert.equal(s.settled.threads.a.record.key, "completed:run_a_1");
  });
});

describe("the Settled section and the bot's reopen mark", () => {
  it("a mark older than the settle doesn't count; a send racing the move (marked while still Active, after the backend settled it) does", async () => {
    // Marked by a send before the thread settled: the user reopening it later stays quiet.
    const reopened = { a: at(-MIN) };
    const s = setup({ tracked: ["a"], reopened });
    s.core.applyHttpSnapshot({ threads: [shell("a", { settledAt: at(MIN) })] });
    await s.pass();
    assert.equal(s.settled.threads.a.settledAt, at(MIN), "the backend's own settle time");
    const storeSettled = { a: at(MIN) };
    const quiet = setup({ tracked: ["a"], storeSettled, reopened, settled: s.settled });
    quiet.core.applyHttpSnapshot({ threads: [shell("a", { latestRunId: "run_a_2", latestRunStartedAt: at(2 * MIN), latestRunCompletedAt: at(3 * MIN) })] });
    quiet.clock.now += 5 * MIN;
    await quiet.pass();
    assert.ok(quiet.settled.threads.a);
    assert.deepEqual(quiet.posts, []);

    // The bot settled it, then sent into it before the watcher moved it: marked while Active, after the backend's settle.
    const raced = { a: at(MIN + 1000) };
    const r = setup({ tracked: ["a"], reopened: raced });
    r.core.applyHttpSnapshot({ threads: [shell("a", { settledAt: at(MIN) })] });
    await r.pass();
    const back = setup({ tracked: ["a"], storeSettled, reopened: raced, settled: r.settled });
    back.core.applyHttpSnapshot({ threads: [shell("a", { latestRunId: "run_a_2", latestRunStartedAt: at(2 * MIN), latestRunCompletedAt: at(3 * MIN) })] });
    back.clock.now += 5 * MIN;
    await back.pass();
    assert.equal(back.settled.threads.a, undefined);
    assert.deepEqual(back.posts.map((p) => p.status), ["completed"]);
  });
});

describe("the Settled section across a restart", () => {
  it("a turn the user ran in a settled thread while no watcher ran gets no final wake: it stays settled (Codex review)", async () => {
    const state = { createdAt: "2026-10-21T07:00:00.000Z", lastSeenAt: at(HOUR), threads: {} };
    const settled = { threads: { a: { bot: "CoreBot", settledAt: at(MIN), record: { bot: "CoreBot", key: "completed:run_a_1", status: "completed", at: T_DONE, outcome: "notified" } } } };
    const s = setup({ state, settled, storeSettled: { a: at(MIN) } });
    s.clock.now = DONE_MS + 3 * HOUR;
    s.core.applyHttpSnapshot({ threads: [shell("a", { latestRunId: "run_a_2", latestRunStartedAt: at(2 * HOUR), latestRunCompletedAt: at(2 * HOUR + MIN), latestUserMessageAt: at(2 * HOUR) })] });
    await s.pass();
    await s.pass();
    assert.deepEqual(s.posts, []);
    assert.ok(s.settled.threads.a);
  });

  it("a settled thread whose next turn ended while no watcher ran still gets that turn's final wake", async () => {
    // Run 1's wake went out and the thread settled (moved); while no watcher ran, it was reused for run 2, which ended
    // after the last watcher last heard from T3, and settled again.
    const state = { createdAt: "2026-10-21T07:00:00.000Z", lastSeenAt: at(HOUR), threads: {} };
    const settled = { threads: { a: { bot: "CoreBot", settledAt: at(MIN), record: { bot: "CoreBot", key: "completed:run_a_1", status: "completed", at: T_DONE, outcome: "notified" } } } };
    const s = setup({ state, settled });
    s.clock.now = DONE_MS + 3 * HOUR;
    s.core.applyHttpSnapshot({ threads: [shell("a", { latestRunId: "run_a_2", latestRunStartedAt: at(2 * HOUR), latestRunCompletedAt: at(2 * HOUR + MIN), settledAt: at(2 * HOUR + 2 * MIN) })] });
    await s.pass();
    await s.pass();
    assert.deepEqual(s.posts.map((p) => [p.status, p.final]), [["completed", true]]);
    assert.equal(s.settled.threads.a.record.key, "completed:run_a_2", "decided, it went back with that wake");
    assert.ok(s.logs.some((l) => l.event === "thread-final-owed"));
  });

  it("a wake record moving either way is always in one of the two files", async () => {
    const files = { state: {}, settled: {} };
    const check = () => {
      const has = Boolean(files.state.a) || Boolean(files.settled.a?.record);
      assert.ok(has, "a crash now would lose the record");
    };
    const s = setup({
      onPersist: (state) => {
        files.state = structuredClone(state.threads);
        check();
      },
      onPersistSettled: (settled) => {
        files.settled = structuredClone(settled.threads);
        check();
      },
    });
    s.core.applyHttpSnapshot({ threads: [shell("a")] });
    await s.pass();
    s.core.applyHttpSnapshot({ threads: [shell("a", { settledAt: at(MIN) })] });
    await s.pass();
    s.core.flushPersist();
    assert.ok(files.settled.a && !files.state.a);
    s.core.applyHttpSnapshot({ threads: [shell("a")] });
    await s.pass();
    s.core.flushPersist();
    assert.ok(files.state.a && !files.settled.a);
  });
});

describe("the Settled section when a write can't be made", () => {
  const notified = { bot: "CoreBot", key: "completed:run_a_1", status: "completed", at: T_DONE, outcome: "notified" };

  it("a watcher that no longer owns the files moves nothing either way and writes nothing", async () => {
    let owner = true;
    const writes = { state: 0 };
    const s = setup({ ownsState: () => owner, onPersist: () => void writes.state++ });
    s.core.applyHttpSnapshot({ threads: [shell("a")] });
    await s.pass();
    s.core.applyHttpSnapshot({ threads: [shell("a", { settledAt: at(MIN) })] });
    await s.pass();
    assert.ok(s.settled.threads.a);
    owner = false;
    const before = { state: writes.state, settled: s.writes.settled };
    s.core.applyHttpSnapshot({ threads: [shell("a")] });
    await s.pass();
    assert.deepEqual({ state: writes.state, settled: s.writes.settled }, before, "a successor's files are left alone");
    assert.ok(s.settled.threads.a, "still in the section");
    assert.equal(s.state.threads.a, undefined);
  });

  it("after a failed write the section is written again on the next pass, even when the thread was unsettled meanwhile (Codex review)", async () => {
    let fail = true;
    const s = setup({ onPersistSettled: () => !fail });
    s.core.applyHttpSnapshot({ threads: [shell("a")] });
    await s.pass();
    s.core.applyHttpSnapshot({ threads: [shell("a", { settledAt: at(MIN) })] });
    await s.pass();
    assert.equal(s.settled.threads.a, undefined);
    const tries = s.writes.settled;
    // Unsettled before the next pass: nothing moves, but the write that may have landed in part is made again, so the
    // store follows what the watcher keeps (the thread Active).
    fail = false;
    s.core.applyHttpSnapshot({ threads: [shell("a")] });
    await s.pass();
    assert.ok(s.writes.settled > tries, "written again");
    assert.equal(s.settled.threads.a, undefined);
    const after = s.writes.settled;
    await s.pass();
    assert.equal(s.writes.settled, after, "and only until one lands");
  });

  it("a thread whose move into the section wasn't written stays active, with its record, and moves on a later pass", async () => {
    let fail = true;
    const s = setup({ onPersistSettled: () => !fail });
    s.core.applyHttpSnapshot({ threads: [shell("a")] });
    await s.pass();
    s.core.applyHttpSnapshot({ threads: [shell("a", { settledAt: at(MIN) })] });
    await s.pass();
    assert.equal(s.settled.threads.a, undefined);
    assert.equal(s.state.threads.a.key, "completed:run_a_1", "its record is still in the state file");
    assert.equal(s.core.stats.activeThreads, 1);
    fail = false;
    await s.pass();
    assert.equal(s.settled.threads.a.record.key, "completed:run_a_1");
    assert.equal(s.state.threads.a, undefined);
  });

  it("a thread whose record couldn't be written back stays in the section, and comes back once it can", async () => {
    let fail = true;
    const settled = { threads: { a: { bot: "CoreBot", settledAt: at(MIN), record: notified } } };
    const s = setup({ settled, onPersist: () => !fail });
    s.core.applyHttpSnapshot({ threads: [shell("a")] });
    await s.pass();
    assert.ok(s.settled.threads.a, "kept in the section");
    assert.equal(s.state.threads.a, undefined);
    assert.deepEqual(s.posts, []);
    fail = false;
    await s.pass();
    assert.equal(s.settled.threads.a, undefined);
    assert.equal(s.state.threads.a.key, "completed:run_a_1");
    assert.deepEqual(s.posts, [], "and not woken again for that wake");
  });
});

describe("the Settled section when its write fails after a thread came back", () => {
  it("writes it on a later pass, so the file doesn't keep the thread as settled", async () => {
    let fail = true;
    const files = { settled: null };
    const settled = { threads: { a: { bot: "CoreBot", settledAt: at(MIN), record: { bot: "CoreBot", key: "completed:run_a_1", status: "completed", at: T_DONE, outcome: "notified" } } } };
    const s = setup({
      settled,
      onPersistSettled: (sec) => {
        if (fail) return false;
        files.settled = structuredClone(sec.threads);
        return true;
      },
    });
    s.core.applyHttpSnapshot({ threads: [shell("a")] });
    await s.pass();
    assert.equal(s.state.threads.a.key, "completed:run_a_1", "back in the active state");
    assert.equal(files.settled, null, "the section's file not written yet");
    fail = false;
    await s.pass();
    assert.deepEqual(files.settled, {}, "written on a later pass with nothing else changing");
  });
});

describe("a CLI session that is done", () => {
  const session = (o = {}) => ({
    threadId: "codex-th",
    bot: "CoreBot",
    backend: "codex",
    sessionId: "s_1",
    startedAt: at(-HOUR),
    state: "stopped",
    stateAt: T_DONE,
    activity: { turn: 1, runStatus: "interrupted", runStartedAt: at(-5 * MIN), runEndedAt: T_DONE, runs: [] },
    ...o,
  });

  it("stopped (archived) is settled: it moves to the Settled section and gets no idle reminder a day later", async () => {
    const s = setup({ tracked: ["codex-th"] });
    s.core.applyHttpSnapshot({ threads: [sessionShellThread(session({ archivedAt: T_DONE }))] });
    await s.pass();
    s.clock.now += 25 * HOUR;
    await s.pass();
    assert.deepEqual(s.posts, []);
    assert.ok(s.settled.threads["codex-th"]);
  });

  it("gone from its CLI (not stopped by the bot): its last turn's end wakes once, then no idle reminder", async () => {
    const s = setup({ tracked: ["codex-th"] });
    s.core.applyHttpSnapshot({ threads: [sessionShellThread(session({ goneAt: T_DONE }))] });
    await s.pass();
    assert.deepEqual(s.posts.map((p) => p.status), ["interrupted"]);
    s.clock.now += 25 * HOUR;
    await s.pass();
    // Only that wake (re-sent, as the bot hasn't read it: this test's policy re-sends every wake), no idle reminder.
    assert.deepEqual([...new Set(s.posts.map((p) => p.status))], ["interrupted"]);
  });
});

describe("the session registry", () => {
  it("is parsed again only when the file changed", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-registry-"));
    try {
      const deps = { registryFile: path.join(dir, "cli-sessions.json") };
      recordSession({ bot: "CoreBot", backend: "codex", threadId: "th_1", sessionId: "s_1", state: "idle" }, deps);
      const first = readSessionRegistry(deps);
      assert.equal(readSessionRegistry(deps), first, "unchanged: the same parse");
      recordSession({ bot: "CoreBot", backend: "codex", threadId: "th_1", sessionId: "s_1", state: "busy" }, deps);
      const second = readSessionRegistry(deps);
      assert.notEqual(second, first);
      assert.equal(second.sessions.th_1.state, "busy");
      // A hand edit is seen too.
      writeFileSync(deps.registryFile, JSON.stringify({ sequence: 9, sessions: {} }));
      assert.deepEqual(readSessionRegistry(deps), { sequence: 9, sessions: {} });
      rmSync(deps.registryFile);
      assert.deepEqual(readSessionRegistry(deps), { sequence: 0, sessions: {} });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps every session however long ago it stopped, and slims a finished one to what reusing it needs", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-registry-"));
    try {
      let now = DONE_MS;
      const deps = { registryFile: path.join(dir, "cli-sessions.json"), now: () => now };
      const digest = (n) => `sha256:${String(n).padStart(16, "c")}${"0".repeat(48)}`;
      // Two sessions with three turns each, prompts, messages and applied events; one is then stopped by the bot
      // (archived), the other's process just went away (stopped, still an active thread).
      for (const id of ["th_done", "th_idle"]) {
        recordSession({ bot: "CoreBot", backend: "codex", threadId: id, sessionId: `s_${id}`, state: "idle" }, deps);
        updateSessions((sessions) => {
          let rec = sessions[id];
          let i = 0;
          for (let turn = 1; turn <= 3; turn++) {
            rec = applyHookEvent(rec, { id: `${id}_${i++}`, event: "prompt-submitted", at: T_DONE, promptId: digest(turn % 2) });
            rec = applyHookEvent(rec, { id: `${id}_${i++}`, event: "turn-ended", at: T_DONE, message: `turn ${turn} done ${"x".repeat(500)}` });
          }
          rec = applyHookEvent(rec, { id: `${id}_${i++}`, event: "session-ended", at: T_DONE });
          sessions[id] = rec;
        }, deps);
      }
      const before = sessionShellThread(findSession("th_done", deps));
      const fullSize = JSON.stringify(findSession("th_idle", deps)).length;
      markSessionArchived("th_done", true, deps);

      // A year later, after more writes: both are still there.
      now += 365 * 24 * HOUR;
      recordSession({ bot: "CoreBot", backend: "codex", threadId: "th_new", sessionId: "s_new", state: "busy" }, deps);
      const done = findSession("th_done", deps);
      const idle = findSession("th_idle", deps);
      assert.ok(done && idle, "no session is dropped on a timer");

      // The finished one is slim; the active one keeps everything.
      assert.deepEqual(done.activity.prompts, []);
      assert.equal(done.activity.runs.length, 1);
      assert.equal(done.activity.messages.length, 1);
      assert.equal(idle.activity.prompts.length, 3);
      assert.ok(JSON.stringify(done).length < fullSize / 2, `slim: ${JSON.stringify(done).length} vs ${fullSize} bytes`);
      // To the watcher it is the same thread (as settled now): same run, status and times, so no wake again for it.
      const after = sessionShellThread(done);
      for (const field of ["status", "latestRunId", "latestRunStartedAt", "latestRunCompletedAt", "latestUserMessageAt"]) {
        assert.equal(after[field], before[field], field);
      }
      assert.ok(after.settledAt);

      // Reused: the bot's send takes the archive mark off; turns and prompt numbering go on where they were.
      markSessionArchived("th_done", false, deps);
      updateSessions((sessions) => {
        sessions.th_done = applyHookEvent(sessions.th_done, { id: "th_done_new", event: "prompt-submitted", at: T_DONE, promptId: digest(1) });
      }, deps);
      const reused = findSession("th_done", deps);
      assert.equal(sessionShellThread(reused).latestRunId, "th_done:turn:4");
      assert.equal(reused.activity.prompts.at(-1).id, `${digest(1)}#3`, "the third prompt of that text");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never drops the count of a text the bot sent, so a user's repeat of it is still told from the bot's", () => {
    const digest = (n) => `sha256:${String(n).padStart(16, "b")}${"0".repeat(48)}`;
    const key = (n) => digest(n).slice(7, 23);
    let rec = { threadId: "th_1", bot: "CoreBot", backend: "codex", sessionId: "s_1", state: "idle", startedAt: T_DONE, stateAt: T_DONE };
    // The bot sent text 0 (its sent log has `digest(0)`); then the user typed 600 other texts.
    const botSent = () => new Set([key(0)]);
    let i = 0;
    const prompt = (n) => {
      rec = applyHookEvent(rec, { id: `ev_${i++}`, event: "prompt-submitted", at: T_DONE, promptId: digest(n) }, { botSent });
    };
    prompt(0);
    for (let n = 1; n <= SESSION_PROMPT_COUNTS_MAX + 100; n++) prompt(n);
    assert.equal(rec.activity.promptCounts[key(0)], 1, "kept, although used longest ago");
    assert.equal(Object.keys(rec.activity.promptCounts).length, SESSION_PROMPT_COUNTS_MAX);
    // The user types text 0 now: `#2`, not the id of the bot's prompt.
    prompt(0);
    assert.equal(rec.activity.prompts.at(-1).id, `${digest(0)}#2`);
  });

  it("keeps the counts of the prompt texts used last, up to SESSION_PROMPT_COUNTS_MAX", () => {
    const digest = (n) => `sha256:${String(n).padStart(16, "a")}${"0".repeat(48)}`;
    let rec = { threadId: "th_1", bot: "CoreBot", backend: "codex", sessionId: "s_1", state: "idle", startedAt: T_DONE, stateAt: T_DONE };
    const prompt = (n, i) => {
      rec = applyHookEvent(rec, { id: `ev_${i}`, event: "prompt-submitted", at: T_DONE, promptId: digest(n) });
    };
    let i = 0;
    prompt(0, i++);
    for (let n = 1; n < SESSION_PROMPT_COUNTS_MAX + 50; n++) {
      prompt(n, i++);
      // The first text keeps coming back now and then: it is never the one used longest ago.
      if (n % 100 === 0) prompt(0, i++);
    }
    const counts = rec.activity.promptCounts;
    assert.equal(Object.keys(counts).length, SESSION_PROMPT_COUNTS_MAX);
    assert.equal(counts[digest(0).slice(7, 23)], 1 + Math.floor((SESSION_PROMPT_COUNTS_MAX + 49) / 100));
    assert.equal(counts[digest(1).slice(7, 23)], undefined, "the one used longest ago went first");
    assert.equal(counts[digest(SESSION_PROMPT_COUNTS_MAX + 49).slice(7, 23)], 1);
  });
});

describe("watch --status", () => {
  it("counts the active and settled threads of each backend", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "gd-settled-"));
    try {
      await withHome(home, () => {
        for (const [threadId, backend] of [["th_1", "t3"], ["th_2", "t3"], ["codex-1", "codex"], ["codex-2", "codex"]]) upsertThread({ bot: "CoreBot", threadId, backend });
        assert.equal(settleThreads([{ threadId: "th_2", settledAt: T_DONE }, { threadId: "codex-1", settledAt: T_DONE }, { threadId: "codex-gone" }]), 2);
        assert.deepEqual(threadCounts(), { t3: { active: 1, settled: 1 }, codex: { active: 1, settled: 1 } });
        assert.deepEqual(listThreads({ backend: "codex", state: "settled" }).map((r) => r.threadId), ["codex-1"]);
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
