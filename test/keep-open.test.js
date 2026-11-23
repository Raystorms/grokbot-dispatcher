// The keep-open mark: a thread the bot keeps open is unsettled by the watcher right after T3 settles it on its PR's
// merge (once that settle's final wake went out, exactly as it does without the mark), so it keeps auto-compacting and
// sending wakes; `settle` takes the mark off, and so does `keep-open --off`.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createWatcherCore } from "../lib/watcher/core/index.js";
import { KEEP_OPEN_MAX_REOPENS, KEEP_OPEN_MAX_TRIES, KEEP_OPEN_RETRY_MS } from "../lib/watcher/core/constants.js";
import { createKeepOpen } from "../lib/watcher/core/keep-open.js";
import { pendingWork } from "../lib/backend/t3/pending-work.js";
import { BACKEND_ENV, registerBackend } from "../lib/backend/index.js";
import { run as launch } from "../lib/cli/commands/launch.js";
import { run as send } from "../lib/cli/commands/send.js";
import { run as keepOpen } from "../lib/cli/commands/keep-open.js";
import { run as read } from "../lib/cli/commands/read.js";
import { keepOpenThread, organizeThread } from "../lib/sessions/thread-actions.js";
import { setBotName } from "../lib/state/bots.js";
import { getThread, trackedThreads, upsertThread } from "../lib/state/thread-store.js";
import { updateTakeover } from "../lib/state/takeover-store.js";
import { SNOOZE_INDEFINITE_UNTIL } from "../lib/thread-snooze.js";
import { withHome } from "./cli-env.js";
import { BOT_ID, OTHER_BOT_ID } from "./fixtures.js";

const run = (id, n) => `run:${id}:ordinal:${n}`;
const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};

const shell = (id, o = {}) => ({
  id,
  projectId: "proj_1",
  title: `T ${id}`,
  status: "completed",
  latestRunId: run(id, 1),
  activeRunId: null,
  latestRunRequestedAt: "2026-11-17T19:50:00.000Z",
  latestRunStartedAt: "2026-11-17T19:50:00.000Z",
  latestRunCompletedAt: "2026-11-17T19:55:00.000Z",
  pendingRuntimeRequest: null,
  pendingBackgroundTasks: [],
  settledAt: null,
  ...o,
});
const running = (id, n, startedAt, o = {}) =>
  shell(id, { status: "running", latestRunId: run(id, n), activeRunId: run(id, n), latestRunStartedAt: startedAt, latestRunCompletedAt: null, ...o });
const completed = (id, n, startedAt, completedAt, o = {}) => shell(id, { latestRunId: run(id, n), latestRunStartedAt: startedAt, latestRunCompletedAt: completedAt, ...o });

/**
 * A core on a fake clock under the default wake policy (a 45 s settle window), its Settled section in memory, and the
 * backend's unsettle faked (`reopens`: the threads it was asked to unsettle; `env.reopenError`: it fails with that).
 * `tracked[i].keepOpen` is the store's mark. `show(iso, ...threads)`: T3's stream shows those threads at `iso`, then
 * the passes (and timers due).
 */
function setup({ tracked = [{ bot: "CoreBot", threadId: "th_a", keepOpen: true }], reopen = true, takenOver = false, now = "2026-11-17T19:50:00.000Z", wake } = {}) {
  const clock = { now: Date.parse(now) };
  const posts = [];
  const logs = [];
  const timers = [];
  const reopens = [];
  const state = { createdAt: "2026-11-17T18:00:00.000Z", threads: {} };
  const settled = { threads: {} };
  /**
   * `reopenError`: the unsettle fails with it; `onReopen`: runs while the unsettle is on its way; `takeovers`: what
   * takeover.json holds; `projection`: what a projection read waits for (a user message being classified); `settles`:
   * the threads settled again.
   */
  const env = { reopenError: null, onReopen: null, takeovers: {}, projection: null, settles: [], settleFailures: 0 };
  const core = createWatcherCore({
    pendingWork,
    state,
    baseline: false,
    settled,
    persistSettled: () => true,
    persist: () => {},
    readTracked: () => tracked.map((t) => (settled.threads[t.threadId] ? { ...t, settled: true, settledAt: settled.threads[t.threadId].settledAt } : t)),
    readConfig: () => ({ bots: { CoreBot: { url: "https://hooks.example/x", key: "k", header: "Authorization" } }, ...(wake ? { wake: { CoreBot: wake } } : {}) }),
    post: async (_e, payload) => {
      posts.push(payload);
      return { ok: true, status: 200, attempts: 1 };
    },
    log: (event, fields) => logs.push({ event, at: new Date(clock.now).toISOString(), ...fields }),
    now: () => clock.now,
    later: (ms, fn) => timers.push({ due: clock.now + ms, fn }),
    fetchResultProjection: async () => ({ runs: [], visibleTurnItems: [] }),
    headCommit: async () => null,
    // The user took the thread over (takeover.json), with takeover detection on.
    ...(takenOver
      ? {
          fetchProjection: async () => (env.projection ? env.projection : { runs: [], visibleTurnItems: [] }),
          readTakeovers: () => ({ threads: env.takeovers }),
          readSent: () => ({ messages: new Map(), requests: new Map() }),
        }
      : {}),
    // The store's mark as it is now: the tracked list's.
    isKeptOpen: (threadId) => tracked.find((t) => t.threadId === threadId)?.keepOpen === true,
    settleThread: async (threadId) => {
      env.settles.push(threadId);
      if (env.settleFailures > 0) {
        env.settleFailures -= 1;
        throw new Error("T3 rejected thread.settle: busy");
      }
    },
    ...(reopen
      ? {
          reopenThread: async (threadId) => {
            reopens.push({ threadId, at: new Date(clock.now).toISOString(), posted: posts.length });
            env.onReopen?.();
            if (env.reopenError) throw new Error(env.reopenError);
            return { threadId };
          },
        }
      : {}),
  });
  let seq = 1;
  const show = async (iso, ...threads) => {
    clock.now = Date.parse(iso);
    if (threads.length) core.applyStreamValues(threads.map((thread) => ({ kind: "thread.updated", sequence: ++seq, thread })));
    for (let i = 0; i < 3; i++) {
      for (const t of timers.splice(0)) {
        if (t.due <= clock.now) t.fn();
        else timers.push(t);
      }
      await core.evaluate();
      await flush();
    }
  };
  /** A watcher already running: its first look shows each thread idle after an earlier turn, then `threads`. */
  const start = async (...threads) => {
    core.applyHttpSnapshot({
      snapshotSequence: 1,
      threads: threads.map((t) => shell(t.id, { latestRunId: run(t.id, 0), latestRunStartedAt: "2026-11-17T17:00:00.000Z", latestRunCompletedAt: "2026-11-17T17:10:00.000Z" })),
    });
    await core.evaluate();
    await flush();
    await show(new Date(clock.now).toISOString(), ...threads);
  };
  const events = (name) => logs.filter((l) => l.event === name);
  return { core, posts, logs, reopens, settled, clock, env, show, start, events, tracked };
}

const MERGED_AT = "2026-11-17T20:03:30.639Z";
const END = "2026-11-17T20:03:30.608Z";
const START = "2026-11-17T19:50:00.000Z";

describe("keep-open: T3 settles a marked thread on its PR's merge", () => {
  it("the final wake goes out as without the mark, then the thread is unsettled and stays active, and its next turn wakes the bot", async () => {
    const s = setup();
    await s.start(running("th_a", 1, START));
    // The last turn ends; its wake waits out the settle window.
    await s.show("2026-11-17T20:03:30.805Z", completed("th_a", 1, START, END));
    assert.deepEqual(s.posts, []);
    // T3 settles the thread (the PR merged): the end goes out as the final wake, as it does for any thread.
    await s.show("2026-11-17T20:03:30.974Z", completed("th_a", 1, START, END, { settledAt: MERGED_AT }));
    assert.deepEqual(
      s.posts.map((p) => [p.threadId, p.status, p.final]),
      [["th_a", "completed", true]],
    );
    // Then, instead of moving to the Settled section, it is unsettled: only after the final wake went out.
    await s.show("2026-11-17T20:03:34.000Z");
    assert.equal(s.reopens.length, 1);
    assert.equal(s.reopens[0].threadId, "th_a");
    assert.equal(s.reopens[0].posted, 1, "asked once the final wake had gone out");
    assert.equal(s.events("keep-open-unsettled").length, 1);
    assert.equal(s.events("threads-settled").length, 0);
    assert.equal(s.settled.threads.th_a, undefined, "never in the Settled section");
    // T3 shows it unsettled: nothing more goes out for that turn, and it isn't asked again.
    await s.show("2026-11-17T20:03:35.000Z", completed("th_a", 1, START, END, { settledAt: null }));
    await s.show("2026-11-17T20:10:00.000Z");
    assert.equal(s.posts.length, 1);
    assert.equal(s.reopens.length, 1);
    // The bot keeps working in it: the next turn's end wakes it as usual.
    await s.show("2026-11-17T20:20:00.000Z", running("th_a", 2, "2026-11-17T20:20:00.000Z"));
    await s.show("2026-11-17T20:25:00.000Z", completed("th_a", 2, "2026-11-17T20:20:00.000Z", "2026-11-17T20:25:00.000Z"));
    await s.show("2026-11-17T20:26:00.000Z");
    assert.deepEqual(
      s.posts.map((p) => [p.status, p.final ?? false, p.runId ?? null]).map(([status, final]) => [status, final]),
      [
        ["completed", true],
        ["completed", false],
      ],
    );
  });

  it("completed and settled in one update: the final wake goes out first, then the unsettle", async () => {
    const s = setup();
    await s.start(running("th_a", 2, "2026-11-17T20:05:00.000Z"));
    await s.show("2026-11-17T20:12:55.050Z", completed("th_a", 2, "2026-11-17T20:05:00.000Z", "2026-11-17T20:12:55.000Z", { settledAt: "2026-11-17T20:12:55.030Z" }));
    await s.show("2026-11-17T20:12:56.000Z");
    assert.deepEqual(
      s.posts.map((p) => [p.status, p.final]),
      [["completed", true]],
    );
    assert.equal(s.reopens.length, 1);
    assert.ok(s.reopens[0].posted >= 1, "after the final wake");
    assert.equal(s.settled.threads.th_a, undefined);
  });

  it("settled again after a reopen (a second PR merged): unsettled again", async () => {
    const s = setup();
    await s.start(completed("th_a", 1, START, END));
    await s.show("2026-11-17T20:05:00.000Z", completed("th_a", 1, START, END, { settledAt: "2026-11-17T20:05:00.000Z" }));
    await s.show("2026-11-17T20:05:01.000Z", completed("th_a", 1, START, END, { settledAt: null }));
    await s.show("2026-11-17T21:00:00.000Z", completed("th_a", 1, START, END, { settledAt: "2026-11-17T21:00:00.000Z" }));
    assert.equal(s.reopens.length, 2);
    assert.equal(s.settled.threads.th_a, undefined);
  });

  it("without the mark (never set, or taken off with keep-open --off): it is left settled and moves to the Settled section", async () => {
    const s = setup({ tracked: [{ bot: "CoreBot", threadId: "th_a" }], wake: { settledFinal: "send" } });
    await s.start(running("th_a", 1, START));
    await s.show("2026-11-17T20:03:30.974Z", completed("th_a", 1, START, END, { settledAt: MERGED_AT }));
    await s.show("2026-11-17T20:03:34.000Z");
    assert.deepEqual(
      s.posts.map((p) => [p.status, p.final]),
      [["completed", true]],
    );
    assert.deepEqual(s.reopens, []);
    assert.ok(s.settled.threads.th_a, "settled as before");
  });

  it("a mark taken off before T3 settles the thread: no unsettle", async () => {
    const s = setup();
    await s.start(running("th_a", 1, START));
    await s.show("2026-11-17T20:03:30.805Z", completed("th_a", 1, START, END));
    // keep-open --off (the store's mark gone from the watcher's list).
    delete s.tracked[0].keepOpen;
    await s.show("2026-11-17T20:03:30.974Z", completed("th_a", 1, START, END, { settledAt: MERGED_AT }));
    await s.show("2026-11-17T20:03:34.000Z");
    assert.deepEqual(s.reopens, []);
    assert.ok(s.settled.threads.th_a);
  });

  it("a snoozed or archived thread, or one the user has, stays settled (logged once)", async () => {
    for (const [why, extra] of [
      ["snoozed", { snoozedUntil: SNOOZE_INDEFINITE_UNTIL }],
      ["archived", { archivedAt: "2026-11-17T20:04:00.000Z" }],
    ]) {
      const s = setup();
      await s.start(completed("th_a", 1, START, END));
      await s.show("2026-11-17T20:05:00.000Z", completed("th_a", 1, START, END, { settledAt: "2026-11-17T20:05:00.000Z", ...extra }));
      await s.show("2026-11-17T20:06:00.000Z");
      assert.deepEqual(s.reopens, [], why);
      assert.deepEqual(
        s.events("keep-open-skipped").map((l) => l.reason),
        [why],
        why,
      );
    }
    const s = setup({ takenOver: true });
    s.env.takeovers = { th_a: { state: "taken-over" } };
    await s.start(completed("th_a", 1, START, END));
    await s.show("2026-11-17T20:05:00.000Z", completed("th_a", 1, START, END, { settledAt: "2026-11-17T20:05:00.000Z" }));
    await s.show("2026-11-17T20:06:00.000Z");
    assert.deepEqual(s.reopens, []);
    assert.deepEqual(
      s.events("keep-open-skipped").map((l) => l.reason),
      ["user-has-it"],
    );
  });

  it("a dry run (no reopenThread) leaves it settled", async () => {
    const s = setup({ reopen: false });
    await s.start(completed("th_a", 1, START, END));
    await s.show("2026-11-17T20:05:00.000Z", completed("th_a", 1, START, END, { settledAt: "2026-11-17T20:05:00.000Z" }));
    assert.ok(s.settled.threads.th_a);
  });

  it("an unsettle that fails is tried again, and after the last try the thread is left settled", async () => {
    const s = setup();
    s.env.reopenError = "T3 rejected thread.unsettle: boom";
    await s.start(completed("th_a", 1, START, END));
    let t = Date.parse("2026-11-17T20:05:00.000Z");
    await s.show(new Date(t).toISOString(), completed("th_a", 1, START, END, { settledAt: "2026-11-17T20:05:00.000Z" }));
    assert.equal(s.reopens.length, 1);
    assert.equal(s.settled.threads.th_a, undefined, "kept active while it is tried again");
    for (let i = 1; i < KEEP_OPEN_MAX_TRIES; i++) {
      t += KEEP_OPEN_RETRY_MS + 1000;
      await s.show(new Date(t).toISOString());
    }
    assert.equal(s.reopens.length, KEEP_OPEN_MAX_TRIES);
    assert.equal(s.events("keep-open-failed").length, KEEP_OPEN_MAX_TRIES);
    assert.equal(s.events("keep-open-gave-up").length, 1);
    await s.show(new Date(t + 1000).toISOString());
    assert.ok(s.settled.threads.th_a, "left settled");
    assert.equal(s.reopens.length, KEEP_OPEN_MAX_TRIES);
  });
});

describe("keep-open: the watcher's edge cases", () => {
  it("an unsettle that goes through while the thread still shows the same settle is tried at most KEEP_OPEN_MAX_TRIES times", async () => {
    const s = setup();
    await s.start(completed("th_a", 1, START, END));
    let t = Date.parse("2026-11-17T20:05:00.000Z");
    await s.show(new Date(t).toISOString(), completed("th_a", 1, START, END, { settledAt: "2026-11-17T20:05:00.000Z" }));
    for (let i = 0; i < KEEP_OPEN_MAX_TRIES + 2; i++) {
      t += KEEP_OPEN_RETRY_MS + 1000;
      await s.show(new Date(t).toISOString());
    }
    assert.equal(s.reopens.length, KEEP_OPEN_MAX_TRIES);
    assert.equal(s.events("keep-open-gave-up").length, 1);
    assert.ok(s.settled.threads.th_a, "left settled");
  });

  // The settle's final wake waits for the classification (skip-checking), so the thread isn't done with yet either.
  it("settled while a user message in it is still being classified: neither unsettled nor left settled meanwhile", async () => {
    const s = setup({ takenOver: true });
    await s.start(completed("th_a", 1, START, END, { latestUserMessageAt: START }));
    // A new user message: its classification reads the thread's projection, which doesn't answer yet.
    s.env.projection = new Promise(() => {});
    await s.show("2026-11-17T20:04:00.000Z", completed("th_a", 1, START, END, { latestUserMessageAt: "2026-11-17T20:04:00.000Z" }));
    await s.show("2026-11-17T20:05:00.000Z", completed("th_a", 1, START, END, { latestUserMessageAt: "2026-11-17T20:04:00.000Z", settledAt: "2026-11-17T20:05:00.000Z" }));
    await s.show("2026-11-17T20:06:00.000Z");
    assert.deepEqual(s.reopens, []);
    assert.equal(s.settled.threads.th_a, undefined, "not moved meanwhile");
    assert.deepEqual(s.events("keep-open-skipped"), []);
  });

  it("the bot's settle took the mark off since the pass's list was read: no unsettle", async () => {
    const s = setup();
    await s.start(completed("th_a", 1, START, END));
    // The store says unmarked; the watcher's list (read at the start of the pass) still says marked.
    const list = s.tracked[0];
    let reads = 0;
    Object.defineProperty(list, "keepOpen", { get: () => (reads++ === 0 ? true : undefined), configurable: true });
    await s.show("2026-11-17T20:05:00.000Z", completed("th_a", 1, START, END, { settledAt: "2026-11-17T20:05:00.000Z" }));
    assert.deepEqual(s.reopens, []);
  });

  it("settled again and again (something keeps settling it): unsettled at most KEEP_OPEN_MAX_REOPENS times an hour", async () => {
    const s = setup();
    await s.start(completed("th_a", 1, START, END));
    let t = Date.parse("2026-11-17T20:05:00.000Z");
    for (let i = 0; i < KEEP_OPEN_MAX_REOPENS + 2; i++) {
      const at = new Date(t).toISOString();
      await s.show(at, completed("th_a", 1, START, END, { settledAt: at }));
      t += 1000;
      if (!s.settled.threads.th_a) await s.show(new Date(t).toISOString(), completed("th_a", 1, START, END, { settledAt: null }));
      t += 60_000;
    }
    assert.equal(s.reopens.length, KEEP_OPEN_MAX_REOPENS);
    assert.deepEqual(
      s.events("keep-open-skipped").map((l) => l.reason),
      ["reopened-too-often"],
    );
    assert.ok(s.settled.threads.th_a, "left settled");
  });

  it("a settle again after that race that fails at first is tried again, a minute apart", async () => {
    const s = setup();
    s.env.onReopen = () => delete s.tracked[0].keepOpen;
    s.env.settleFailures = KEEP_OPEN_MAX_TRIES - 1;
    await s.start(completed("th_a", 1, START, END));
    let t = Date.parse("2026-11-17T20:05:00.000Z");
    await s.show(new Date(t).toISOString(), completed("th_a", 1, START, END, { settledAt: "2026-11-17T20:05:00.000Z" }));
    assert.equal(s.env.settles.length, 1, "not back to back");
    for (let i = 1; i < KEEP_OPEN_MAX_TRIES; i++) {
      t += KEEP_OPEN_RETRY_MS + 1000;
      await s.show(new Date(t).toISOString());
    }
    assert.equal(s.env.settles.length, KEEP_OPEN_MAX_TRIES);
    assert.equal(s.events("keep-open-resettle-retry").length, KEEP_OPEN_MAX_TRIES - 1);
    assert.equal(s.events("keep-open-resettled").length, 1);
    assert.equal(s.events("keep-open-resettle-failed").length, 0);
  });

  /** The keep-open part on its own: `userHold` is what step-in says of the user, `reopens` what it unsettled. */
  function part({ userHold = null } = {}) {
    const logs = [];
    const reopens = [];
    const ctx = {
      deps: { reopenThread: async (id) => reopens.push(id) },
      scheduleAt: () => {},
      evaluate: () => {},
      log: (event, fields) => logs.push({ event, ...fields }),
      liveById: new Map(),
      nowMs: () => Date.parse("2026-11-17T21:00:00.000Z"),
      isSnoozed: () => false,
      stepIn: { userHold: () => userHold },
      canSend: () => true,
    };
    return { keepOpen: createKeepOpen(ctx), logs, reopens };
  }
  const settledLive = { id: "th_a", settledAt: "2026-11-17T20:05:00.000Z" };
  const marked = (o = {}) => ({ bot: "CoreBot", threadId: "th_a", keepOpen: true, ...o });

  it("a settle from before the thread was marked is not undone: marking a settled thread doesn't reopen it", () => {
    const p = part();
    assert.equal(p.keepOpen.hold(marked({ keepOpenAt: "2026-11-17T20:06:00.000Z" }), settledLive), false);
    assert.deepEqual(p.logs.map((l) => l.reason), ["settled-before-mark"]);
    // Marked before the settle (or by launch, with no time): undone.
    assert.equal(part().keepOpen.hold(marked({ keepOpenAt: "2026-11-17T20:04:00.000Z" }), settledLive), true);
    assert.equal(part().keepOpen.hold(marked(), settledLive), true);
  });

  it("the user: one who has it, or a message of theirs that came with the settle, leaves it settled; one being classified waits", () => {
    for (const [hold, kept, reason] of [
      ["held", false, "user-has-it"],
      ["unseen", false, "user-typed"],
      ["pending", true, undefined],
    ]) {
      const p = part({ userHold: hold });
      assert.equal(p.keepOpen.hold(marked(), settledLive), kept, hold);
      assert.deepEqual(p.reopens, [], hold);
      assert.equal(p.logs.find((l) => l.event === "keep-open-skipped")?.reason, reason, hold);
    }
  });

  it("a thread brought back from the Settled section only for its final wake is left settled (leaveSettled)", () => {
    const { keepOpen, reopens } = part();
    const live = settledLive;
    keepOpen.leaveSettled("th_a", live);
    assert.equal(keepOpen.hold({ bot: "CoreBot", threadId: "th_a", keepOpen: true }, live), false);
    assert.deepEqual(reopens, []);
    // A later settle (the bot reopened it, another PR merged) is undone as usual.
    assert.equal(keepOpen.hold({ bot: "CoreBot", threadId: "th_a", keepOpen: true }, { ...live, settledAt: "2026-11-18T09:00:00.000Z" }), true);
  });

  it("the bot's settle lands while the unsettle is on its way: settled again", async () => {
    const s = setup();
    s.env.onReopen = () => delete s.tracked[0].keepOpen;
    await s.start(completed("th_a", 1, START, END));
    await s.show("2026-11-17T20:05:00.000Z", completed("th_a", 1, START, END, { settledAt: "2026-11-17T20:05:00.000Z" }));
    assert.equal(s.reopens.length, 1);
    assert.deepEqual(s.env.settles, ["th_a"]);
    assert.equal(s.events("keep-open-resettled").length, 1);
    assert.equal(s.events("keep-open-unsettled").length, 0);
  });
});

/** A backend with launch, send, read and organize, all faked; `calls` logs what it was asked. */
function plainBackend({ settleError, archived = false } = {}) {
  const calls = [];
  const backend = {
    name: "plain",
    connect: async () => ({}),
    turns: {
      launchOptions: () => ({ required: [] }),
      launch: async () => ({ threadId: "th_1", resumed: false, attachments: [], projectId: null, workspaceStrategy: null, branch: null, messageId: "msg_1" }),
      send: async (_s, threadId, _text, { beforeDispatch } = {}) => {
        beforeDispatch?.("msg_2");
        calls.push(["send", threadId]);
        return { messageId: "msg_2" };
      },
      landing: async () => ({ landed: "started" }),
      wait: async () => ({}),
    },
    models: {
      validate: (_s, args) => ({ modelSelection: { model: args.model }, warnings: [] }),
      instanceOf: async () => null,
      set: async () => ({}),
    },
    threads: {
      list: async () => [],
      get: async (_s, id) => ({ id, archived }),
      snapshot: async () => ({}),
      resolveId: async (_s, raw) => raw,
      owns: () => false,
    },
    messages: {
      read: async (_s, threadId) => ({ view: { status: "completed", messages: [] }, cursor: null, threadId }),
    },
    organize: Object.fromEntries(
      ["settle", "unsettle", "archive", "unarchive", "rename", "fork"].map((m) => [
        m,
        async (_s, threadId) => {
          calls.push([m, threadId]);
          if (m === "settle" && archived) throw Object.assign(new Error(`Thread ${threadId} is archived.`), { code: "thread-archived" });
          if (m === "settle" && settleError) throw new Error(settleError);
          return {};
        },
      ]),
    ),
  };
  return { backend, calls };
}

/** A home with the store holding one thread of the bot's and one of another bot's, on the plain backend. */
async function withStore(fn, opts) {
  const home = mkdtempSync(path.join(tmpdir(), "gd-keep-open-"));
  mkdirSync(path.join(home, ".grokbot-dispatcher"), { recursive: true });
  const { backend, calls } = plainBackend(opts);
  const unregister = registerBackend(backend);
  try {
    return await withHome(home, async () => {
      process.env[BACKEND_ENV] = "plain";
      setBotName(BOT_ID, "CoreBot");
      upsertThread({ bot: BOT_ID, threadId: "th_own", backend: "plain", title: "A" });
      upsertThread({ bot: OTHER_BOT_ID, threadId: "th_other", backend: "plain", title: "B" });
      return await fn(calls);
    });
  } finally {
    unregister();
    rmSync(home, { recursive: true, force: true });
  }
}

const marked = (id) => getThread(id)?.keepOpen === true;

describe("keep-open: the mark in the thread store", () => {
  it("keep-open sets it, --off clears it, and the watcher's list carries it", async () => {
    await withStore(async () => {
      assert.deepEqual(await keepOpen({ values: { bot: BOT_ID, thread: "th_own" }, flags: {}, positional: ["keep-open"] }, "keep-open"), { ok: true, threadId: "th_own", keepOpen: true, changed: true });
      assert.equal(marked("th_own"), true);
      assert.equal(trackedThreads().find((t) => t.threadId === "th_own").keepOpen, true);
      assert.ok(Number.isFinite(Date.parse(trackedThreads().find((t) => t.threadId === "th_own").keepOpenAt)), "when it was marked");
      assert.equal((await keepOpenThread({ bot: BOT_ID, thread: "th_own" })).changed, false, "already set");
      assert.deepEqual(await keepOpen({ values: { bot: BOT_ID, thread: "th_own" }, flags: { off: true }, positional: ["keep-open"] }, "keep-open"), { ok: true, threadId: "th_own", keepOpen: false, changed: true });
      assert.equal(marked("th_own"), false);
      assert.equal(Object.hasOwn(trackedThreads().find((t) => t.threadId === "th_own"), "keepOpen"), false, "unmarked: no auto-unsettle");
      assert.equal(Object.hasOwn(getThread("th_own"), "keepOpen"), false, "the field goes, not set to false");
    });
  });

  it("only the bot that started the thread can mark it, --any-thread or not", async () => {
    await withStore(async () => {
      await assert.rejects(keepOpenThread({ bot: BOT_ID, thread: "th_other" }), /not one of this bot's threads/);
      await assert.rejects(keepOpen({ values: { bot: BOT_ID, thread: "th_other" }, flags: { "any-thread": true }, positional: ["keep-open"] }, "keep-open"), /no --any-thread/);
      assert.equal(marked("th_other"), false);
    });
  });

  it("an explicit settle clears the mark and the thread stays settled; the mark stays off when the settle fails", async () => {
    await withStore(async (calls) => {
      await keepOpenThread({ bot: BOT_ID, thread: "th_own" });
      const out = await organizeThread({ bot: BOT_ID, thread: "th_own", action: "settle" });
      assert.equal(out.keepOpenCleared, true);
      assert.equal(marked("th_own"), false);
      assert.deepEqual(calls, [["settle", "th_own"]], "settled, and nothing unsettles it");
      // A settle of an unmarked thread says nothing about the mark.
      assert.equal(Object.hasOwn(await organizeThread({ bot: BOT_ID, thread: "th_own", action: "settle" }), "keepOpenCleared"), false);
    });
    await withStore(
      async () => {
        await keepOpenThread({ bot: BOT_ID, thread: "th_own" });
        await assert.rejects(organizeThread({ bot: BOT_ID, thread: "th_own", action: "settle" }), (e) => /boom/.test(e.message) && e.keepOpenCleared === true && /keep-open mark was taken off/.test(e.message));
        assert.equal(marked("th_own"), false, "it may have landed: the bot asked for it to end");
      },
      { settleError: "boom" },
    );
  });

  it("a settle on the bot's behalf (merge) leaves a marked thread unsettled and marked", async () => {
    await withStore(async (calls) => {
      await keepOpenThread({ bot: BOT_ID, thread: "th_own" });
      assert.deepEqual(await organizeThread({ bot: BOT_ID, thread: "th_own", action: "settle", auto: true }), { threadId: "th_own", action: "settle", settled: false, keptOpen: true });
      assert.deepEqual(calls, []);
      assert.equal(marked("th_own"), true);
    });
  });

  it("a settle on the bot's behalf of a marked thread its backend archived goes through, recorded as done", async () => {
    await withStore(
      async () => {
        await keepOpenThread({ bot: BOT_ID, thread: "th_own" });
        const out = await organizeThread({ bot: BOT_ID, thread: "th_own", action: "settle", auto: true });
        assert.deepEqual([out.settled, out.alreadyArchived, out.keptOpen], [true, true, undefined]);
        assert.equal(getThread("th_own").state, "settled");
        assert.equal(marked("th_own"), true, "kept for a later reopen");
      },
      { archived: true },
    );
  });

  it("unsettle leaves the mark as it is", async () => {
    await withStore(async () => {
      await keepOpenThread({ bot: BOT_ID, thread: "th_own" });
      await organizeThread({ bot: BOT_ID, thread: "th_own", action: "unsettle" });
      assert.equal(marked("th_own"), true);
    });
  });

  it("launch --keep-open marks the new thread; without it, nothing is marked", async () => {
    await withStore(async () => {
      const values = { bot: BOT_ID, model: "m1", title: "Fix", prompt: "Fix it." };
      const out = await launch({ values, flags: { "keep-open": true }, lists: {} });
      assert.equal(out.keepOpen, true);
      assert.equal(marked("th_1"), true);
    });
    await withStore(async () => {
      const out = await launch({ values: { bot: BOT_ID, model: "m1", title: "Fix", prompt: "Fix it." }, flags: {}, lists: {} });
      assert.equal(Object.hasOwn(out, "keepOpen"), false);
      assert.equal(marked("th_1"), false);
    });
  });

  it("send --keep-open marks the bot's own thread; another bot's thread is refused before anything is sent", async () => {
    await withStore(async (calls) => {
      const out = await send({ values: { bot: BOT_ID, thread: "th_own", prompt: "Go on." }, flags: { "keep-open": true }, lists: {} });
      assert.equal(out.keepOpen, true);
      assert.equal(marked("th_own"), true);
      await assert.rejects(send({ values: { bot: BOT_ID, thread: "th_other", prompt: "Go on." }, flags: { "keep-open": true, "any-thread": true }, lists: {} }), /not one of this bot's threads/);
      assert.equal(marked("th_other"), false);
      assert.deepEqual(
        calls.filter((c) => c[0] === "send"),
        [["send", "th_own"]],
      );
    });
  });

  it("send --keep-open refused for a key used for another message leaves no mark", async () => {
    await withStore(async () => {
      await send({ values: { bot: BOT_ID, thread: "th_own", prompt: "One.", key: "k1" }, flags: {}, lists: {} });
      await assert.rejects(send({ values: { bot: BOT_ID, thread: "th_own", prompt: "Two.", key: "k1" }, flags: { "keep-open": true }, lists: {} }), (e) => e.code === "command-key-reused");
      assert.equal(marked("th_own"), false);
    });
  });

  it("read shows the mark, and read --settle drops it with the settle", async () => {
    await withStore(async () => {
      await keepOpenThread({ bot: BOT_ID, thread: "th_own" });
      const out = await read({ positional: ["read"], values: { bot: BOT_ID, thread: "th_own" }, flags: {} });
      assert.equal(out.keepOpen, true);
      const settled = await read({ positional: ["read"], values: { bot: BOT_ID, thread: "th_own" }, flags: { settle: true } });
      assert.equal(settled.settle.keepOpenCleared, true);
      assert.equal(Object.hasOwn(settled, "keepOpen"), false);
      assert.ok(getThread("th_own").botSettledAt, "read --settle is the bot's own settle: no final wake for the end it just read");
    });
  });

  it("read says the user has the thread, and what they typed (the pause sends no wake)", async () => {
    await withStore(async () => {
      updateTakeover("th_own", () => ({ bot: BOT_ID, state: "paused", since: "2026-10-21T08:03:00.000Z", at: "2026-10-21T08:03:01.000Z", message: "I'll finish this one" }));
      const out = await read({ positional: ["read"], values: { bot: BOT_ID, thread: "th_own" }, flags: {} });
      assert.deepEqual(out.takeover, { state: "paused", since: "2026-10-21T08:03:00.000Z", message: "I'll finish this one" });
      // A send into the T3 thread goes out, and says so too: its wakes stay held until handback.
      const sent = await send({ values: { bot: BOT_ID, thread: "th_own", prompt: "Go on." }, flags: {}, lists: {} });
      assert.deepEqual(sent.takeover, out.takeover, "the same block as read's");
    });
  });
});
