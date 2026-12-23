// `claim` and `send --claim`: a thread the bot didn't start becomes its own in the thread store. What the watcher does
// with it is in watcher-claim.test.js.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runCommand } from "../lib/cli/run-command.js";
import { captureFailures } from "../lib/cli/output.js";
import { parseArgv } from "../lib/cli/parse-args.js";
import { run as batch } from "../lib/cli/commands/batch.js";
import { commandHelpFor } from "../lib/cli/help.js";
import { claimThread } from "../lib/sessions/claim.js";
import { setBotNotifyConfig } from "../lib/state/notify-config.js";
import { recordSession } from "../lib/state/session-registry.js";
import { readSentLog } from "../lib/state/sent-log.js";
import { takeoverState, updateTakeover } from "../lib/state/takeover-store.js";
import { claimStoredThread } from "../lib/state/thread-claim.js";
import { resolveBusyWorktrees } from "../lib/backend/claude/sessions.js";
import { resolveBusyWorktreePaths } from "../lib/backend/t3/worktree-busy.js";
import { botThreads, getThread, settleThreads, trackedThreads, upsertThread } from "../lib/state/thread-store.js";
import { fakeBackend, withFakeBackend } from "./helpers/fake-backend.js";
import { tempDir } from "./helpers/temp.js";
import { BOT_ID, GROKBOT_WEBHOOK_KEY, GROKBOT_WEBHOOK_URL, OTHER_BOT_ID, THREAD_ID, THREAD_UUID } from "./fixtures.js";

const THREAD = "th_1";

/** A backend holding one thread the user started, logging what reached it (`calls`). */
function claimable(live = {}) {
  const calls = [];
  const hooks = {};
  const thread = { id: THREAD, title: "Fix the parser", status: "running", settled: false, projectId: "proj_1", instanceId: "inst_1", model: "m1", worktreePath: null, branch: "main", ...live };
  const backend = fakeBackend({
    name: "claimable",
    threads: { get: async (_s, id) => (id === THREAD ? thread : null) },
    turns: {
      send: async (_s, threadId, _text, opts) => {
        await hooks.beforePost?.();
        opts.beforeDispatch?.("m_1");
        calls.push(["send", threadId, getThread(threadId)?.bot]);
        return { messageId: "m_1" };
      },
      landing: async () => ({ landed: "started" }),
    },
    requests: { pending: async () => hooks.pending ?? [] },
    organize: {
      rename: async (_s, threadId, title) => {
        if (hooks.renameError) throw new Error(hooks.renameError);
        calls.push(["rename", threadId, title]);
        return { title };
      },
    },
  });
  return { backend, calls, hooks };
}

/** `fn(cli, fake)` in a home of its own; `cli("claim --thread th_1")` runs a command line as the bot. `threads` belong to OTHER_BOT_ID unless they say. */
function inHome({ live, threads = [] } = {}, fn) {
  const fake = claimable(live);
  const deps = { ensureThreadStore: () => {}, ensureWatcherRunning: () => {} };
  const cli = (...args) => captureFailures(() => runCommand(parseArgv([...args.join(" ").split(" "), "--bot", BOT_ID]), deps));
  return withFakeBackend(fake.backend, { home: tempDir("gd-claim-"), threads: threads.map((t) => ({ bot: OTHER_BOT_ID, threadId: THREAD, title: "KitBot · Theirs", ...t })) }, async () => {
    setBotNotifyConfig(BOT_ID, { url: GROKBOT_WEBHOOK_URL, key: GROKBOT_WEBHOOK_KEY });
    return fn(cli, fake);
  });
}

const hold = (state = "paused", bot = OTHER_BOT_ID) => updateTakeover(THREAD, () => ({ bot, state, since: new Date().toISOString(), at: new Date().toISOString() }));
const owned = (e) => e.code === "thread-owned" && e.message.includes(OTHER_BOT_ID) && /--force/.test(e.message) && e.details.owner === OTHER_BOT_ID;

describe("claim", () => {
  it("an untracked thread becomes an active thread of the bot, as the backend shows it", () =>
    inHome({ live: { worktreePath: "/Users/me/dev/app-wt-1", branch: "fix" } }, async (cli, fake) => {
      const out = await cli("claim --thread th_1");
      assert.deepEqual(out, { ok: true, threadId: THREAD, alreadyOwned: false, title: "Fix the parser", status: "running" });
      const rec = getThread(THREAD);
      assert.equal(rec.bot, BOT_ID);
      assert.equal(rec.backend, "claimable");
      assert.equal(rec.state, "active");
      assert.deepEqual([rec.title, rec.projectId, rec.model, rec.workspace, rec.branch], ["Fix the parser", "proj_1", "m1", "worktree", "fix"]);
      const [tracked] = trackedThreads();
      assert.equal(tracked.bot, BOT_ID);
      assert.equal(tracked.settled, false);
      assert.ok(Date.parse(tracked.claimedAt));
      assert.deepEqual(fake.calls, [], "nothing is sent into it");
    }));

  it("a thread the backend doesn't have is refused, and nothing is recorded", () =>
    inHome({}, async (cli) => {
      await assert.rejects(cli("claim --thread th_gone"), (e) => e.code === "thread-gone");
      assert.equal(getThread("th_gone"), null);
    }));

  it("claiming it again only marks when (the user's messages by then pause nothing), but --title still renames it", () =>
    inHome({}, async (cli, fake) => {
      await cli("claim --thread th_1");
      const before = getThread(THREAD);
      const again = await cli("claim --thread th_1");
      assert.equal(again.alreadyOwned, true);
      const { reclaimedAt, updatedAt: _u, ...after } = getThread(THREAD);
      const { updatedAt: _b, ...same } = before;
      assert.deepEqual(after, same);
      assert.ok(Date.parse(reclaimedAt) >= Date.parse(before.claimedAt));
      const renamed = await cli("claim --thread th_1 --title Parser");
      assert.equal(renamed.alreadyOwned, true);
      assert.equal(renamed.title, "CoreBot · Parser");
      assert.deepEqual(fake.calls, [["rename", THREAD, "CoreBot · Parser"]]);
      assert.equal(getThread(THREAD).title, "CoreBot · Parser");
      assert.equal(getThread(THREAD).claimedAt, before.claimedAt);
    }));

  it("--title on a new claim renames it in the backend and the store; an empty one claims nothing", () =>
    inHome({}, async (cli) => {
      assert.equal((await cli("claim --thread th_1 --title Parser")).title, "CoreBot · Parser");
      assert.equal(getThread(THREAD).title, "CoreBot · Parser");
    }).then(() =>
      inHome({}, async (cli) => {
        await assert.rejects(cli("claim --thread th_1 --title="), /--title/);
        assert.equal(getThread(THREAD), null);
      }),
    ));

  it("a rename that fails says the thread is claimed all the same", () =>
    inHome({}, async (cli, fake) => {
      fake.hooks.renameError = "T3 said no";
      await assert.rejects(cli("claim --thread th_1 --title Parser"), /is this bot's now, but it was not renamed: T3 said no/);
      assert.equal(getThread(THREAD).bot, BOT_ID);
    }));

  it("another bot's thread is refused without --force or --any-thread, and left as it was", () =>
    inHome({ threads: [{}] }, async (cli, fake) => {
      const before = getThread(THREAD);
      await assert.rejects(cli("claim --thread th_1 --title Mine"), owned);
      assert.deepEqual(getThread(THREAD), before);
      assert.deepEqual(fake.calls, []);
    }));

  for (const flag of ["--force", "--any-thread"]) {
    it(`${flag} moves another bot's thread, without its wake group and keep-open mark`, () =>
      inHome({ threads: [{ group: "build", keepOpen: true, pauseAt: 20 }] }, async (cli) => {
        const out = await cli(`claim --thread th_1 ${flag}`);
        assert.equal(out.previousBot, OTHER_BOT_ID);
        assert.equal(out.alreadyOwned, false);
        const rec = getThread(THREAD);
        assert.equal(rec.bot, BOT_ID);
        assert.equal(rec.pauseAt, 20, "the thread's own thresholds stay");
        assert.deepEqual([rec.group, rec.keepOpen], [undefined, undefined]);
        assert.deepEqual(botThreads(OTHER_BOT_ID), []);
        assert.equal(trackedThreads().length, 1);
      }));
  }

  it("a claim that lost the race to another bot is refused by the store itself", () =>
    inHome({ threads: [{}] }, () => {
      assert.throws(() => claimStoredThread({ bot: BOT_ID, threadId: THREAD, backend: "claimable" }), owned);
      assert.equal(getThread(THREAD).bot, OTHER_BOT_ID);
    }));

  for (const state of ["paused", "taken-over"]) {
    it(`ends a user takeover (${state}), on the bot's own thread too`, () =>
      inHome({ threads: [{ bot: BOT_ID }] }, async (cli) => {
        hold(state, BOT_ID);
        const out = await cli("claim --thread th_1");
        assert.equal(out.alreadyOwned, true);
        assert.equal(out.takeoverEnded, true);
        assert.equal(takeoverState(THREAD), null);
        assert.ok(getThread(THREAD).claimedAt, "the watcher starts it afresh");
      }));
  }

  it("a settled thread is reopened for the watcher, which tracks it once its backend shows it unsettled", () =>
    inHome({ live: { settled: true, status: "completed" }, threads: [{}] }, async (cli) => {
      settleThreads([{ threadId: THREAD, settledAt: "2026-10-21T08:00:00.000Z" }]);
      const out = await cli("claim --thread th_1 --force");
      assert.equal(out.settled, true);
      assert.ok(Date.parse(getThread(THREAD).reopenedAt) > Date.parse("2026-10-21T08:00:00.000Z"));
    }));

  it("says so when the bot has no webhook to be woken by", () =>
    inHome({}, async (_cli, fake) => {
      const { openWorker } = await import("../lib/backend/index.js");
      const out = await claimThread({ bot: OTHER_BOT_ID, worker: openWorker({ bot: OTHER_BOT_ID, backend: fake.backend }), threadId: THREAD });
      assert.match(out.warnings[0], /no webhook/);
    }));

  it("a CLI session is refused", () =>
    inHome({ threads: [{}] }, async (cli) => {
      recordSession({ threadId: THREAD, sessionId: "s_1", backend: "claude", bot: OTHER_BOT_ID });
      await assert.rejects(cli("claim --thread th_1 --force"), (e) => e.code === "unsupported-capability");
      assert.equal(getThread(THREAD).bot, OTHER_BOT_ID);
    }));

  it("runs in a batch, which hands it --bot and --any-thread, and has its own help", () =>
    inHome({ threads: [{}] }, async () => {
      const out = await batch({ values: { bot: BOT_ID }, flags: { "any-thread": true }, lists: {} }, "batch", { input: "claim --thread th_1 --title 'New name'\n" });
      assert.equal(out.ok, true, JSON.stringify(out));
      assert.equal(out.steps[0].result.previousBot, OTHER_BOT_ID);
      assert.equal(getThread(THREAD).title, "CoreBot · New name");
      assert.match(commandHelpFor("claim"), /--title <text>/);
    }));
});

describe("send --claim", () => {
  it("claims an untracked thread before the prompt goes out, with or without --any-thread", async () => {
    for (const any of ["", " --any-thread"]) {
      await inHome({}, async (cli, fake) => {
        const out = await cli(`send --thread th_1 --prompt Go --claim${any}`);
        assert.deepEqual(fake.calls, [["send", THREAD, BOT_ID]], "the bot's by the time the message goes out");
        assert.deepEqual(out.claim, { alreadyOwned: false, title: "Fix the parser", status: "running" });
        assert.deepEqual(readSentLog(BOT_ID).threads[THREAD].messages, ["m_1"]);
      });
    }
  });

  it("without --claim, --any-thread sends and leaves the thread whose it was", () =>
    inHome({ threads: [{}] }, async (cli) => {
      const out = await cli("send --thread th_1 --prompt Go --any-thread");
      assert.equal(out.claim, undefined);
      assert.equal(getThread(THREAD).bot, OTHER_BOT_ID);
    }));

  it("another bot's thread needs --any-thread or --force: else nothing is claimed or sent", () =>
    inHome({ threads: [{}] }, async (cli, fake) => {
      await assert.rejects(cli("send --thread th_1 --prompt Go --claim"), owned);
      assert.deepEqual(fake.calls, []);
      assert.equal((await cli("send --thread th_1 --prompt Go --claim --any-thread")).claim.previousBot, OTHER_BOT_ID);
      assert.deepEqual(fake.calls, [["send", THREAD, BOT_ID]]);
    }));

  it("ends a takeover there before it, but one that lands after the claim still refuses the send", () =>
    inHome({ threads: [{}] }, async (cli, fake) => {
      hold("taken-over");
      await cli("send --thread th_1 --prompt Go --claim --force");
      assert.equal(takeoverState(THREAD), null);
      fake.hooks.beforePost = () => hold("taken-over", BOT_ID);
      await assert.rejects(cli("send --thread th_1 --prompt More --claim"), (e) => e.code === "session-taken-over");
      assert.equal(fake.calls.length, 1);
    }));

  it("a thread waiting on a question is refused before the claim, with a command the bot may run", () =>
    inHome({}, async (cli, fake) => {
      fake.hooks.pending = [{ type: "question", requestId: "req_1" }];
      const e = await cli("send --thread th_1 --prompt Go --claim").catch((x) => x);
      assert.equal(e.code, "awaiting-input");
      assert.match(e.details.resolveWith[0], /^answer .*--any-thread/);
      assert.equal(getThread(THREAD), null);
    }));

  it("--keep-open and --pause-at work on the thread it claims", () =>
    inHome({}, async (cli) => {
      await cli("send --thread th_1 --prompt Go --claim --keep-open --pause-at 15");
      const rec = getThread(THREAD);
      assert.deepEqual([rec.bot, rec.keepOpen, rec.pauseAt], [BOT_ID, true, 15]);
    }));

  it("a retry with the same --key replays: the user's takeover since is left alone", () =>
    inHome({}, async (cli, fake) => {
      await cli("send --thread th_1 --prompt Go --claim --key k-1");
      hold("paused", BOT_ID);
      const again = await cli("send --thread th_1 --prompt Go --claim --key k-1");
      assert.equal(again.replayed, true);
      assert.equal(fake.calls.length, 1);
      assert.equal(takeoverState(THREAD).state, "paused");
    }));
});

it("a thread the store holds under the other form of its id is claimed under the one its backend gave", () =>
  inHome({}, () => {
    for (const bot of [OTHER_BOT_ID, BOT_ID]) {
      upsertThread({ bot, threadId: THREAD_ID, backend: "t3", title: "T" });
      const { alreadyOwned, record } = claimStoredThread({ bot: BOT_ID, threadId: THREAD_UUID, backend: "t3" }, { force: true });
      assert.deepEqual([alreadyOwned, record.threadId, record.title], [bot === BOT_ID, THREAD_UUID, "T"]);
      assert.equal(getThread(THREAD_ID), null);
      assert.deepEqual(trackedThreads().map((t) => [t.threadId, t.bot, Boolean(t.claimedAt)]), [[THREAD_UUID, BOT_ID, true]]);
      // Back to the other form, now the bot's own.
      claimStoredThread({ bot: BOT_ID, threadId: THREAD_ID, backend: "t3" });
    }
  }));

it("a thread claimed from a bot still holds that bot's worktree", () =>
  inHome({}, async () => {
    const worktreePath = "/wt/app-wt-1";
    upsertThread({ bot: OTHER_BOT_ID, threadId: THREAD_ID, backend: "t3", worktreePath });
    claimStoredThread({ bot: BOT_ID, threadId: THREAD_ID, backend: "t3" }, { force: true });
    assert.equal((await resolveBusyWorktrees(OTHER_BOT_ID)).heldPaths.size, 1);
    assert.equal((await resolveBusyWorktreePaths(OTHER_BOT_ID, {})).heldPaths.size, 1, "also when T3 can't be asked");
    settleThreads([{ threadId: THREAD_ID }]);
    assert.equal((await resolveBusyWorktrees(OTHER_BOT_ID)).heldPaths.size, 0);
  }));

it("a claimed thread recorded again by its bot keeps its claim", () =>
  inHome({}, async (cli) => {
    await cli("claim --thread th_1");
    const { claimedAt } = getThread(THREAD);
    upsertThread({ bot: BOT_ID, threadId: THREAD, backend: "claimable", title: "T" });
    assert.equal(getThread(THREAD).claimedAt, claimedAt);
  }));
