// A live thread's own low-usage pause thresholds, changed without relaunching it: `pause-at` and `send --pause-at` /
// `--pause-at-weekly` (lib/cli/thread-pause.js), stored on the thread where the watcher reads them.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { run as pauseAt } from "../lib/cli/commands/pause-at.js";
import { run as send } from "../lib/cli/commands/send.js";
import { parseArgv } from "../lib/cli/parse-args.js";
import { getThread, trackedThreads } from "../lib/state/thread-store.js";
import { launchNoPause } from "../lib/cli/thread-pause.js";
import { withStore } from "./helpers/plain-store.js";
import { BOT_ID } from "./fixtures.js";

const cmd = (values, flags = {}) => pauseAt({ positional: ["pause-at"], values: { bot: BOT_ID, thread: "th_own", ...values }, flags }, "pause-at");
const own = (id) => {
  const rec = getThread(id);
  return [rec.pauseAt, rec.pauseAtWeekly];
};

describe("pause-at: a live thread's thresholds", () => {
  it("sets the 5-hour and weekly thresholds on the thread, shows them, and --reset gives it the defaults back", async () => {
    await withStore(async (calls) => {
      const shown = await cmd({});
      assert.deepEqual(shown, { ok: true, threadId: "th_own", pauseThresholds: { session: 10, weekly: 2, from: { session: "default", weekly: "default" } } });
      const set = await cmd({ percent: "15", weekly: "1" });
      assert.deepEqual([set.pauseAt, set.pauseAtWeekly, set.changed], [15, 1, true]);
      assert.deepEqual(set.pauseThresholds, { session: 15, weekly: 1, from: { session: "thread", weekly: "thread" } });
      assert.deepEqual(own("th_own"), [15, 1]);
      // The watcher's list carries them: it judges the thread by them on its next look.
      const tracked = trackedThreads().find((t) => t.threadId === "th_own");
      assert.deepEqual([tracked.pauseAt, tracked.pauseAtWeekly], [15, 1]);
      assert.equal((await cmd({ percent: "15" })).changed, false, "already so");
      assert.equal((await cmd({ percent: "15", weekly: "1" }, { reset: true })).changed, false, "--reset to the same values changes nothing");
      // --off is the 5-hour one's; the weekly one stays.
      const off = await cmd({}, { off: true });
      assert.deepEqual([off.pauseAt, off.pauseAtWeekly], [null, 1]);
      const weeklyOff = await cmd({ weekly: "off" });
      assert.deepEqual(weeklyOff.pauseThresholds, { session: null, weekly: null, from: { session: "thread", weekly: "thread" } });
      const reset = await cmd({}, { reset: true });
      assert.equal(Object.hasOwn(reset, "pauseAt") || Object.hasOwn(reset, "pauseAtWeekly"), false);
      assert.deepEqual(reset.pauseThresholds, { session: 10, weekly: 2, from: { session: "default", weekly: "default" } });
      assert.equal(Object.hasOwn(getThread("th_own"), "pauseAt"), false, "the fields go");
      assert.deepEqual([(await cmd({ weekly: "3" }, { reset: true })).pauseAtWeekly, getThread("th_own").pauseAt], [3, undefined], "--reset, then the new one");
      assert.deepEqual(calls, [], "nothing is sent to the thread");
    });
  });

  it("checks every value as launch does, before storing anything", async () => {
    await withStore(async () => {
      await cmd({ percent: "12" });
      await assert.rejects(cmd({ percent: "90" }), (e) => e.code === "pause-at-ambiguous" && e.hint.startsWith("--percent 10"));
      await assert.rejects(cmd({ percent: "5", weekly: "98" }), (e) => e.code === "pause-at-ambiguous" && e.hint.startsWith("--weekly 2"));
      await assert.rejects(cmd({ weekly: "x" }), /Invalid --weekly/);
      await assert.rejects(cmd({ percent: "5" }, { off: true }), /--percent or --off, not both/);
      assert.deepEqual(own("th_own"), [12, undefined], "nothing stored by a refused call");
      assert.deepEqual((await cmd({ percent: "70left", weekly: "60left" })).pauseThresholds.weekly, 60);
      // `--weekly --off` parses as the weekly one's off, not the 5-hour one's.
      const argv = parseArgv(["pause-at", "--bot", BOT_ID, "--thread", "th_own", "--weekly", "--off"]);
      assert.deepEqual([argv.values.weekly, argv.flags.off], ["off", undefined]);
    });
  });

  it("--no-pause turns both off, and takes none of the other flags", async () => {
    await withStore(async (calls) => {
      await cmd({ percent: "12", weekly: "3" });
      for (const [values, flags, named] of [
        [{ percent: "5" }, {}, /leave out --percent/],
        [{}, { off: true }, /leave out --off/],
        [{ weekly: "off" }, {}, /leave out --weekly/],
        [{}, { reset: true }, /leave out --reset/],
      ]) {
        await assert.rejects(cmd(values, { "no-pause": true, ...flags }), named);
      }
      assert.deepEqual(own("th_own"), [12, 3], "nothing stored by a refused call");
      const off = await cmd({}, { "no-pause": true });
      assert.deepEqual([off.pauseAt, off.pauseAtWeekly, off.changed], [null, null, true]);
      assert.deepEqual(off.pauseThresholds, { session: null, weekly: null, from: { session: "thread", weekly: "thread" } });
      const tracked = trackedThreads().find((t) => t.threadId === "th_own");
      assert.deepEqual([tracked.pauseAt, tracked.pauseAtWeekly], [null, null], "the watcher reads both off");
      assert.equal((await cmd({}, { "no-pause": true })).changed, false);
      assert.equal(parseArgv(["pause-at", "--bot", BOT_ID, "--thread", "th_own", "--no-pause"]).flags["no-pause"], true);
      assert.deepEqual(calls, []);
    });
  });

  it("another bot's thread only with --any-thread", async () => {
    await withStore(async () => {
      await assert.rejects(cmd({ thread: "th_other", weekly: "1" }), /not one of this bot's threads/);
      assert.equal(getThread("th_other").pauseAtWeekly, undefined);
      assert.equal((await cmd({ thread: "th_other", weekly: "1" }, { "any-thread": true })).pauseAtWeekly, 1);
    });
  });
});

describe("send --no-pause", () => {
  it("turns both of the thread's thresholds off, checked before anything is sent", async () => {
    await withStore(async (calls) => {
      await assert.rejects(
        send({ values: { bot: BOT_ID, thread: "th_own", prompt: "Go on.", "pause-at-weekly": "3" }, flags: { "no-pause": true }, lists: {} }),
        /--no-pause turns off both pause thresholds: leave out --pause-at-weekly/,
      );
      assert.deepEqual(calls, [], "refused before anything is sent");
      const out = await send({ values: { bot: BOT_ID, thread: "th_own", prompt: "Go on." }, flags: { "no-pause": true }, lists: {} });
      assert.deepEqual([out.pauseAt, out.pauseAtWeekly], [null, null]);
      assert.deepEqual(out.pauseThresholds, { session: null, weekly: null, from: { session: "thread", weekly: "thread" } });
      assert.deepEqual(own("th_own"), [null, null]);
      assert.deepEqual(calls, [["send", "th_own"]]);
    });
  });
});

describe("launchNoPause: --no-pause, and a bare --force", () => {
  it("is the flag's, or --force's with no threshold given and no --keep-pause", () => {
    assert.equal(launchNoPause({}, { "no-pause": true }), "flag");
    assert.equal(launchNoPause({}, { "no-pause": true, force: true }), "flag");
    assert.equal(launchNoPause({}, { force: true }), "force", "a forced launch would only pause straight away");
    assert.equal(launchNoPause({ "pause-at": "5" }, { force: true }), null, "a threshold of its own: it keeps the pause");
    assert.equal(launchNoPause({ "pause-at-weekly": "off" }, { force: true }), null);
    assert.equal(launchNoPause({}, { force: true, "keep-pause": true }), null, "a held launch's replay keeps its thresholds");
    assert.equal(launchNoPause({}, {}), null);
    assert.throws(() => launchNoPause({ "pause-at": "5" }, { "no-pause": true }), /leave out --pause-at/);
    assert.throws(() => launchNoPause({}, { "no-pause": true, "keep-pause": true }), /contradict/);
    assert.deepEqual(parseArgv(["launch", "--force", "--no-pause", "--keep-pause"]).flags, { force: true, "no-pause": true, "keep-pause": true });
  });
});

describe("send --pause-at / --pause-at-weekly", () => {
  it("changes the thread's thresholds with the message, and shows them", async () => {
    await withStore(async (calls) => {
      const out = await send({ values: { bot: BOT_ID, thread: "th_own", prompt: "Go on.", "pause-at": "8", "pause-at-weekly": "off" }, flags: {}, lists: {} });
      assert.deepEqual([out.pauseAt, out.pauseAtWeekly], [8, null]);
      assert.deepEqual(out.pauseThresholds, { session: 8, weekly: null, from: { session: "thread", weekly: "thread" } });
      assert.deepEqual(own("th_own"), [8, null]);
      assert.equal(Object.hasOwn(out, "pauseChanged"), false);
      assert.deepEqual(calls, [["send", "th_own"]]);
      // A send without them leaves them, and says nothing of them.
      const plain = await send({ values: { bot: BOT_ID, thread: "th_own", prompt: "More." }, flags: {}, lists: {} });
      assert.equal(Object.hasOwn(plain, "pauseThresholds"), false);
      assert.deepEqual(own("th_own"), [8, null]);
    });
  });

  it("a bad value sends nothing and stores nothing", async () => {
    await withStore(async (calls) => {
      await assert.rejects(
        send({ values: { bot: BOT_ID, thread: "th_own", prompt: "Go on.", "pause-at-weekly": "90" }, flags: {}, lists: {} }),
        (e) => e.code === "pause-at-ambiguous" && e.hint.startsWith("--pause-at-weekly 10"),
      );
      await assert.rejects(send({ values: { bot: BOT_ID, thread: "th_own", prompt: "Go on.", "pause-at": "abc" }, flags: {}, lists: {} }), /Invalid --pause-at/);
      assert.deepEqual(calls, []);
      assert.deepEqual(own("th_own"), [undefined, undefined]);
    });
  });

  it("is applied on a --key replay too, and not by a key refused for another message", async () => {
    await withStore(async (calls) => {
      await send({ values: { bot: BOT_ID, thread: "th_own", prompt: "One.", key: "k1" }, flags: {}, lists: {} });
      await assert.rejects(send({ values: { bot: BOT_ID, thread: "th_own", prompt: "Two.", key: "k1", "pause-at-weekly": "4" }, flags: {}, lists: {} }), (e) => e.code === "command-key-reused");
      assert.equal(getThread("th_own").pauseAtWeekly, undefined);
      const replay = await send({ values: { bot: BOT_ID, thread: "th_own", prompt: "One.", key: "k1", "pause-at-weekly": "4" }, flags: {}, lists: {} });
      assert.deepEqual([replay.replayed, replay.pauseAtWeekly], [true, 4]);
      assert.equal(getThread("th_own").pauseAtWeekly, 4);
      assert.equal(calls.filter((c) => c[0] === "send").length, 1, "sent once");
      // The key's saved output never carries thresholds: a replay without the flags shows none (they may have changed since).
      await send({ values: { bot: BOT_ID, thread: "th_own", prompt: "Three.", key: "k2", "pause-at": "9" }, flags: {}, lists: {} });
      const bare = await send({ values: { bot: BOT_ID, thread: "th_own", prompt: "Three.", key: "k2" }, flags: {}, lists: {} });
      assert.equal(bare.replayed, true);
      assert.equal(Object.hasOwn(bare, "pauseThresholds") || Object.hasOwn(bare, "pauseAt"), false);
    });
  });
});
