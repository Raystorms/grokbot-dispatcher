// A claimed thread in a running watcher (lib/watcher/core/claims.js): the real thread store, sent log and takeover file,
// a core that is never restarted, and `claimStoredThread` as `claim` calls it.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { pendingWork } from "../lib/backend/t3/pending-work.js";
import { recordSentMessage, sentByThread } from "../lib/state/sent-log.js";
import { clearTakeovers, readTakeovers, updateTakeover } from "../lib/state/takeover-store.js";
import { claimStoredThread } from "../lib/state/thread-claim.js";
import { settledSection, trackedThreads, unsettleThreads, upsertThread } from "../lib/state/thread-store.js";
import { readNotifyState, writeNotifyState } from "../lib/state/notify-state-store.js";
import { withHome } from "./cli-env.js";
import { processTable, WT } from "./job-hold-helpers.js";
import { BOT, coreHarness, isoAt, OK, shellThread, SUBAGENT } from "./helpers/core-harness.js";
import { tempDir } from "./helpers/temp.js";
import { BOT_ID, OTHER_BOT_ID } from "./fixtures.js";

const at = isoAt("2026-10-21T08:00:00.000Z", 60_000);
const ms = (n) => Date.parse(at(n));
const ID = "th_1";
const run = (n) => `run:thread:th_1:ordinal:${n}`;
const shell = shellThread({ id: ID, latestRunId: run(1), latestRunStartedAt: at(-30), latestRunCompletedAt: at(-20), latestUserMessageAt: at(-30) });
const running = (n, o = {}) => shell({ status: "running", latestRunId: run(n), activeRunId: run(n), latestRunCompletedAt: null, ...o });
const ended = (n, minute, o = {}) => shell({ latestRunId: run(n), latestRunCompletedAt: at(minute), ...o });
const said = (id, minute, o = {}) => ({ id, role: "user", createdBy: "user", createdAt: at(minute), text: "x", ...o });

/** `fn(w)` with a watcher over the real stores. `w.messages`, `w.runs`: what the thread's projection holds; `w.claim(minute, opts)`: a bot claims it then. */
const watching = ({ threads = [], state, post, policy = { wakePolicy: "all" }, extra } = {}, fn) =>
  withHome(tempDir("gd-watch-claim-"), async () => {
    for (const t of threads) upsertThread({ threadId: ID, bot: OTHER_BOT_ID, backend: "t3", createdAt: at(-60), ...t });
    const w = { messages: [said("u1", -30)], runs: [], sent: [], payloads: [] };
    const settled = settledSection("t3");
    Object.assign(
      w,
      coreHarness({
        now: ms(0),
        state,
        createdAt: at(-120),
        tracked: () => (w.unreadable ? [] : trackedThreads()),
        bots: { [BOT_ID]: BOT, [OTHER_BOT_ID]: BOT },
        post: async (_entry, payload) => {
          await post?.(payload, w);
          w.payloads.push(payload);
          w.sent.push([payload.bot, payload.status, ...(payload.resend ? ["resend"] : [])]);
          return OK();
        },
        extra: {
          wakeDefaults: policy,
          settled,
          persistSettled: () => true,
          fetchProjection: async (id) => {
            w.onRead?.(id);
            return { messages: w.messages, runs: w.runs, runtimeRequests: [] };
          },
          readSent: (id) => sentByThread(id),
          readTakeovers: () => readTakeovers(),
          updateTakeover: (id, change) => updateTakeover(id, change),
          ...extra,
        },
      }),
    );
    w.settled = settled;
    w.claim = (minute, { bot = BOT_ID, ...opts } = {}) => {
      claimStoredThread({ bot, threadId: ID, backend: "t3" }, { force: true, ...opts }, { now: () => ms(minute) });
      clearTakeovers([ID]);
    };
    await fn(w);
  });

describe("watcher: a claimed thread", () => {
  it("an untracked thread is picked up with no restart: its running turn's end wakes the bot, the user's messages before the claim pause nothing", () =>
    watching({}, async (w) => {
      w.messages.push(said("u2", -5));
      await w.snapshot([running(2, { latestUserMessageAt: at(-5) })]);
      w.claim(1);
      await w.showAt(ms(2));
      assert.deepEqual(readTakeovers().threads, {});
      await w.showAt(ms(3), ended(2, 3, { latestUserMessageAt: at(-5) }));
      assert.deepEqual(w.sent, [[BOT_ID, "completed"]]);
    }));

  it("a turn that ended before the claim is not sent; the bot's own next turn is, and is not taken for the user's", () =>
    watching({}, async (w) => {
      await w.snapshot([ended(1, -20)]);
      w.claim(1);
      await w.showAt(ms(2));
      assert.deepEqual(w.sent, []);
      recordSentMessage(BOT_ID, ID, "b1");
      w.messages.push(said("b1", 3));
      await w.showAt(ms(4), running(2, { latestUserMessageAt: at(3) }));
      await w.showAt(ms(5), ended(2, 5, { latestUserMessageAt: at(3) }));
      assert.deepEqual(w.sent, [[BOT_ID, "completed"]]);
      assert.deepEqual(readTakeovers().threads, {});
    }));

  it("a message the user queued before the claim, touched by T3 as it starts after it, is no takeover; a new one is", () =>
    watching({}, async (w) => {
      recordSentMessage(BOT_ID, ID, "b0");
      w.messages.push(said("queued", -1));
      await w.snapshot([running(1, { latestUserMessageAt: at(-1) })]);
      w.claim(1);
      await w.showAt(ms(2));
      w.messages[1] = said("queued", -1, { updatedAt: at(3) });
      await w.showAt(ms(4), running(2, { latestUserMessageAt: at(3) }));
      assert.deepEqual(readTakeovers().threads, {});
      await w.showAt(ms(5), ended(2, 5, { latestUserMessageAt: at(3) }));
      assert.deepEqual(w.sent, [[BOT_ID, "completed"]]);
      w.messages.push(said("u3", 6));
      await w.showAt(ms(7), running(3, { latestUserMessageAt: at(6) }));
      assert.equal(readTakeovers().threads[ID].state, "paused", "the user stepping in after the claim still pauses it");
    }));

  it("a turn that ended after the claim but before the watcher looked is sent", () =>
    watching({}, async (w) => {
      await w.snapshot([running(2)]);
      w.claim(1);
      await w.showAt(ms(3), ended(2, 2));
      assert.deepEqual(w.sent, [[BOT_ID, "completed"]]);
    }));

  it("a question still open when it is claimed wakes the claiming bot", () =>
    watching({ threads: [{}] }, async (w) => {
      const asking = running(2, { pendingRuntimeRequest: { id: "req_1", kind: "user_input", createdAt: at(-2) } });
      await w.snapshot([asking]);
      assert.deepEqual(w.sent, [[OTHER_BOT_ID, "question-pending"]]);
      w.claim(1);
      await w.showAt(ms(2));
      assert.deepEqual(w.sent.slice(1), [[BOT_ID, "question-pending"]]);
      // Hours unread: only the new bot is told again.
      await w.showAt(ms(200));
      assert.ok(w.sent.slice(2).every(([bot]) => bot === BOT_ID), JSON.stringify(w.sent));
    }));

  it("another bot's thread: only the new bot is woken from then on, once per turn", () =>
    watching({ threads: [{}] }, async (w) => {
      await w.snapshot([running(1)]);
      await w.showAt(ms(1), ended(1, 1));
      assert.deepEqual(w.sent, [[OTHER_BOT_ID, "completed"]]);
      w.claim(2);
      await w.showAt(ms(3));
      await w.showAt(ms(4), running(2));
      await w.showAt(ms(5), ended(2, 5));
      await w.showAt(ms(200));
      assert.deepEqual(w.sent.slice(1).filter((s) => !s[2]), [[BOT_ID, "completed"]]);
      assert.ok(w.sent.slice(1).every(([bot]) => bot === BOT_ID), JSON.stringify(w.sent));
    }));

  it("a wake waiting out its settle window for the old bot goes to no one", () =>
    watching({ threads: [{}], policy: { wakePolicy: "act", settleSeconds: 120 } }, async (w) => {
      await w.snapshot([running(1)]);
      await w.showAt(ms(1), ended(1, 1));
      assert.ok(w.state.settling[ID]);
      w.claim(2);
      await w.showAt(ms(10));
      assert.deepEqual(w.sent, []);
      assert.equal(w.state.settling?.[ID], undefined);
    }));

  it("a wake for the old bot still being put together when the thread is claimed is not sent", () =>
    watching({ threads: [{}] }, async (w) => {
      await w.snapshot([running(1)]);
      w.clock.now = ms(1);
      w.stream(ended(1, 1));
      w.claim(2);
      // No pass sees the claim before the wake would go out: its last check does.
      await w.flush();
      assert.deepEqual(w.sent, []);
      await w.showAt(ms(3));
      assert.deepEqual(w.sent, []);
    }));

  it("a question whose wake is reaching the old bot as the thread is claimed still wakes the new one", () =>
    watching(
      {
        threads: [{}],
        post: async (payload, w) => {
          if (payload.bot !== OTHER_BOT_ID) return;
          w.claim(1);
          w.clock.now = ms(2);
          await w.core.evaluate();
        },
      },
      async (w) => {
        await w.snapshot([running(2, { pendingRuntimeRequest: { id: "req_1", kind: "user_input", createdAt: at(-2) } })]);
        await w.flush(); // no further pass: the old bot's send ending is what sends it
        assert.deepEqual(w.sent, [[OTHER_BOT_ID, "question-pending"], [BOT_ID, "question-pending"]]);
      },
    ));

  it("an end held in the old bot's wake pool is not carried in a wake for another of its threads", () =>
    watching({ threads: [{}], policy: { wakePolicy: "all", settleSeconds: 60, poolSeconds: 600 } }, async (w) => {
      const other = (o) => ({ ...running(1), id: "th_2", latestRunId: "run:thread:th_2:ordinal:1", activeRunId: "run:thread:th_2:ordinal:1", ...o });
      upsertThread({ threadId: "th_2", bot: OTHER_BOT_ID, backend: "t3", createdAt: at(-60) });
      await w.snapshot([running(1), other()]);
      await w.showAt(ms(1), ended(1, 1));
      await w.showAt(ms(1.5), other({ status: "completed", activeRunId: null, latestRunCompletedAt: at(1.5) }));
      await w.showAt(ms(2.1));
      assert.equal(w.state.threads[ID].outcome, "pool-held");
      // Claimed while the other thread's wake is being put together.
      w.onRead = (id) => {
        if (id === "th_2") w.claim(2.5);
      };
      await w.showAt(ms(2.6));
      assert.deepEqual(w.sent, [[OTHER_BOT_ID, "completed"]]);
      assert.equal(w.payloads[0].threadId, "th_2");
      assert.equal(w.payloads[0].pooled, undefined);
    }));

  it("the bot claiming its own thread before the watcher looked at the user's message: no pause, and its own waiting wake still goes out", () =>
    watching({ threads: [{ bot: BOT_ID }], policy: { wakePolicy: "all", settleSeconds: 120 } }, async (w) => {
      recordSentMessage(BOT_ID, ID, "b0");
      await w.snapshot([running(1)]);
      await w.showAt(ms(1), ended(1, 1));
      assert.ok(w.state.settling[ID]);
      w.messages.push(said("u2", 1.5));
      w.claim(2);
      await w.showAt(ms(2.5), ended(1, 1, { latestUserMessageAt: at(1.5) }));
      assert.deepEqual(readTakeovers().threads, {});
      await w.showAt(ms(4));
      assert.deepEqual(w.sent, [[BOT_ID, "completed"]]);
      w.messages.push(said("u3", 5));
      await w.showAt(ms(6), running(2, { latestUserMessageAt: at(5) }));
      assert.equal(readTakeovers().threads[ID].state, "paused", "one after it is the user stepping in");
    }));

  it("the turn running as it is claimed wakes the bot when it ends behind a queued one; one that had ended does not", () =>
    watching({}, async (w) => {
      const queued = (active, o = {}) => shell({ status: "queued", latestRunId: run(3), activeRunId: active, latestRunStartedAt: null, latestRunCompletedAt: null, ...o });
      await w.snapshot([queued(run(2))]);
      w.claim(1);
      await w.showAt(ms(2));
      w.runs = [{ id: run(2), status: "completed", startedAt: at(-5), completedAt: at(3) }];
      await w.showAt(ms(4), running(3));
      assert.deepEqual(w.payloads.map((p) => [p.bot, p.status, p.at]), [[BOT_ID, "completed", at(3)]]);
      // Again, claimed once that run had ended but before the watcher had looked it up.
      w.stream(shell({ status: "queued", latestRunId: run(4), activeRunId: run(3), latestRunCompletedAt: null }));
      w.runs.push({ id: run(3), status: "completed", startedAt: at(4), completedAt: at(5) });
      w.claim(6, { bot: OTHER_BOT_ID });
      await w.showAt(ms(7), running(4));
      assert.equal(w.sent.length, 1);
      await w.showAt(ms(9), ended(4, 9));
      assert.deepEqual(w.sent.slice(1), [[OTHER_BOT_ID, "completed"]]);
    }));

  it("a turn that ended before the claim brings no idle reminder a day later", () =>
    watching({}, async (w) => {
      await w.snapshot([ended(1, -20)]);
      w.claim(1);
      await w.showAt(ms(2));
      await w.showAt(ms(26 * 60));
      await w.showAt(ms(50 * 60));
      assert.deepEqual(w.sent, []);
    }));

  it("a pass that can't read the store, or a lost state file, does not apply an old claim again", () =>
    watching({}, async (w) => {
      recordSentMessage(BOT_ID, ID, "b0");
      await w.snapshot([running(2)]);
      w.claim(1);
      await w.showAt(ms(3), ended(2, 3));
      // The user stepped in after the claim and gave it back.
      w.messages.push(said("u2", 4));
      await w.showAt(ms(5), ended(2, 3, { latestUserMessageAt: at(4) }));
      assert.equal(readTakeovers().threads[ID].state, "paused");
      updateTakeover(ID, () => ({ bot: BOT_ID, state: "handed-back", at: at(6) }));
      await w.showAt(ms(7));
      w.unreadable = true;
      await w.showAt(ms(8));
      w.unreadable = false;
      await w.showAt(ms(9));
      assert.deepEqual(w.sent, [[BOT_ID, "completed"]]);
      assert.deepEqual(readTakeovers().threads, {});
      const again = coreHarness({ now: ms(10), createdAt: at(10), tracked: () => trackedThreads(), bots: { [BOT_ID]: BOT }, extra: { fetchProjection: async () => ({ messages: w.messages, runs: [], runtimeRequests: [] }), readSent: (id) => sentByThread(id), readTakeovers: () => readTakeovers(), updateTakeover } });
      await again.snapshot([ended(2, 3, { latestUserMessageAt: at(4) })]);
      await again.pass();
      assert.deepEqual(again.posts, []);
      assert.deepEqual(readTakeovers().threads, {});
    }));

  it("a takeover from before the claim no longer holds the thread, also one the watcher wrote as it was claimed", () =>
    watching({ threads: [{}] }, async (w) => {
      await w.snapshot([running(1)]);
      w.claim(1);
      // A check of the user's message that was under way for the old bot, landing after the claim ended the takeover.
      updateTakeover(ID, () => ({ bot: OTHER_BOT_ID, state: "paused", since: at(-1), at: at(1) }));
      await w.showAt(ms(2));
      assert.deepEqual(readTakeovers().threads, {});
      await w.showAt(ms(3), ended(1, 3));
      assert.deepEqual(w.sent, [[BOT_ID, "completed"]]);
    }));

  it("a claim is applied once: a restart sends nothing again and drops nothing", () =>
    watching({}, async (w) => {
      await w.snapshot([running(2)]);
      w.claim(1);
      await w.showAt(ms(3), ended(2, 3));
      assert.equal(w.sent.length, 1);
      writeNotifyState(w.state);
      const { state } = readNotifyState();
      assert.deepEqual(state.claims, w.state.claims);
      const log = w.logs.filter((l) => l.event === "thread-claimed");
      assert.equal(log.length, 1);
      const again = coreHarness({ now: ms(4), state, tracked: () => trackedThreads(), bots: { [BOT_ID]: BOT }, wakePolicy: "all" });
      await again.snapshot([ended(2, 3)]);
      assert.deepEqual(again.posts, []);
      assert.ok(!again.logs.some((l) => l.event === "thread-claimed"));
    }));

  it("a settled thread the bot claims sends nothing by itself, and wakes the bot once it runs again", () =>
    watching({ threads: [{}] }, async (w) => {
      const done = ended(1, -20, { settledAt: at(-19) });
      await w.snapshot([done]);
      assert.ok(w.settled.threads[ID], "in the Settled section");
      w.claim(1);
      await w.showAt(ms(2));
      assert.equal(w.settled.threads[ID].bot, BOT_ID);
      // A send unsettles it before its turn shows.
      unsettleThreads([ID]);
      await w.showAt(ms(3), ended(1, -20));
      assert.deepEqual(w.sent, []);
      await w.showAt(ms(4), running(2));
      await w.showAt(ms(5), ended(2, 5));
      assert.deepEqual(w.sent, [[BOT_ID, "completed"]]);
    }));

  it("a settled thread claimed while a turn still runs in it wakes the bot once, when that ends", () =>
    watching({}, async (w) => {
      await w.snapshot([running(2, { settledAt: at(-5) })]);
      w.claim(1);
      await w.showAt(ms(2));
      await w.showAt(ms(3), ended(2, 3, { settledAt: at(-5) }));
      await w.showAt(ms(30));
      assert.deepEqual(w.payloads.map((p) => [p.bot, p.status, p.final]), [[BOT_ID, "completed", true]]);
    }));

  it("an end being put together for the old bot as the thread is claimed and goes on is not listed in the new bot's wake", () =>
    watching({ threads: [{}] }, async (w) => {
      await w.snapshot([running(1)]);
      let claimed = false;
      w.onRead = () => {
        if (claimed) return;
        claimed = true;
        w.claim(1.5);
        w.clock.now = ms(2);
        w.core.evaluate();
        w.stream(running(2));
      };
      await w.showAt(ms(1), ended(1, 1));
      assert.ok(claimed);
      w.onRead = null;
      await w.showAt(ms(4), ended(2, 4));
      assert.deepEqual(w.sent, [[BOT_ID, "completed"]]);
      assert.equal(w.payloads[0].foldedEnds, undefined);
    }));

  it("a scan for the old turn's background jobs that ends after the claim holds nothing for the new bot", () => {
    let scanned;
    const listProcesses = () => new Promise((resolve) => (scanned = resolve));
    return watching({ threads: [{}], extra: { listProcesses } }, async (w) => {
      await w.snapshot([running(1, { worktreePath: WT })]);
      await w.showAt(ms(1), ended(1, 1, { worktreePath: WT, latestRunStartedAt: at(-30) }));
      assert.equal(typeof scanned, "function");
      w.claim(2);
      await w.showAt(ms(3));
      scanned(processTable());
      await w.pass();
      assert.deepEqual(w.state.jobHolds, {});
      await w.showAt(ms(24 * 60));
      assert.deepEqual(w.sent, []);
    });
  });

  it("a turn held for a delegated task when it is claimed wakes no one once that task is gone, whatever still runs in its worktree", () =>
    watching({ extra: { pendingWork, listProcesses: async () => processTable() } }, async (w) => {
      const held = ended(1, -20, { worktreePath: WT, pendingBackgroundTasks: [SUBAGENT] });
      await w.snapshot([held]);
      w.claim(1);
      await w.showAt(ms(2));
      await w.showAt(ms(3), ended(1, -20, { worktreePath: WT }));
      await w.showAt(ms(200));
      assert.deepEqual(w.sent, []);
    }));

  it("a turn that ended long before the claim brings no stall for what it left in its worktree", () => {
    let checks = 0;
    const worktreeSignals = async () => (checks++, { dirty: true, processes: [{ pid: 42, cmd: "node dev-server.js", elapsedSec: 5 * 3600 }] });
    return watching({ extra: { worktreeSignals } }, async (w) => {
      await w.snapshot([ended(1, -300, { worktreePath: WT })]);
      w.claim(1);
      await w.showAt(ms(2));
      await w.showAt(ms(300));
      assert.deepEqual(w.sent, []);
      // The bot's own turn after it is watched as usual.
      await w.showAt(ms(301), running(2, { worktreePath: WT }));
      await w.showAt(ms(302), ended(2, 302, { worktreePath: WT }));
      await w.showAt(ms(900));
      assert.ok(checks > 0);
      assert.deepEqual(w.sent.filter((s) => !s[2]), [[BOT_ID, "completed"], [BOT_ID, "stalled"]]);
    });
  });

  for (const [when, baseline] of [["after the watcher first started", false], ["before it did", true]]) {
    it(`a question older than the watcher's first start wakes the bot that claims the thread ${when}`, () =>
      watching({ state: { createdAt: at(0), threads: {} }, extra: { baseline } }, async (w) => {
        const asking = running(2, { pendingRuntimeRequest: { id: "req_1", kind: "user_input", createdAt: at(-5) } });
        if (baseline) w.claim(-1);
        await w.snapshot([asking]);
        if (!baseline) w.claim(1);
        await w.showAt(ms(2));
        assert.deepEqual(w.sent, [[BOT_ID, "question-pending"]]);
      }));
  }

  it("a user's thread already settled when it is claimed gets no final wake for its old turn", () =>
    watching({ state: { createdAt: at(-120), lastSeenAt: at(-60), threads: {} } }, async (w) => {
      await w.snapshot([ended(1, -20, { settledAt: at(-19) })]);
      w.claim(1);
      await w.showAt(ms(2));
      await w.showAt(ms(10));
      assert.deepEqual(w.sent, []);
      // The user writes in it again: the bot has claimed it, so it is tracked again and that turn's end wakes it.
      await w.showAt(ms(11), running(2));
      await w.showAt(ms(12), ended(2, 12));
      assert.deepEqual(w.sent, [[BOT_ID, "completed"]]);
    }));

  it("a low-usage pause under way goes on, for the new bot", () =>
    watching({ threads: [{}], state: { createdAt: at(-120), threads: {}, pauses: { [ID]: { bot: OTHER_BOT_ID, phase: "asked", runId: run(1) } } } }, async (w) => {
      await w.snapshot([running(1)]);
      w.claim(1);
      await w.showAt(ms(2));
      assert.equal(w.state.pauses[ID].bot, BOT_ID);
    }));
});
