import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  autoPickGate,
  buildAutoHoldReason,
  checkExplicitLaunchFloor,
  earliestResetStartAt,
  explicitFloorGate,
  ownPauseFromFlags,
} from "../lib/usage/launch-gate.js";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const NOW = Date.parse("2026-11-20T12:00:00.000Z");
const isoIn = (ms) => new Date(NOW + ms).toISOString();

const win = (id, remainingPercent, resetsAt, kind = "session") => ({ id, label: id, kind, usedPercent: 100 - remainingPercent, remainingPercent, resetsAt });
const account = (instanceId, windows, extra = {}) => ({ instanceId, driver: instanceId, authStatus: "authenticated", limitsAvailable: true, windows, ...extra });

/** 5% left on the 5-hour window (under the default 10), 1% on the weekly one (under the default 2). */
const LOW = [win("five_hour", 5, isoIn(2 * HOUR_MS)), win("seven_day", 1, isoIn(3 * DAY_MS), "weekly")];
const LOW_SUMMARY = { accounts: [account("claudeAgent", LOW)] };

/** Runs explicitFloorGate for CoreBot's `opus` on `claudeAgent` (dispatcher defaults), counting usage reads. */
async function runGate(over = {}) {
  let reads = 0;
  const { usage = async () => LOW_SUMMARY, ...rest } = over;
  const result = await explicitFloorGate({
    bot: "CoreBot",
    settings: {},
    notifyConfig: null,
    instances: ["claudeAgent"],
    model: "opus",
    now: () => NOW,
    readUsage: () => {
      reads += 1;
      return usage();
    },
    ...rest,
  });
  return { result, reads };
}

describe("launch gate: explicit model", () => {
  it("never holds when usage is unreadable", async () => {
    const rows = [
      ["the read throws", () => { throw new Error("usage down"); }],
      ["the read rejects", async () => { throw new Error("usage down"); }],
      ["the read returns nothing", async () => null],
      ["the summary has no accounts", async () => ({})],
      ["the instance has no account", async () => ({ accounts: [account("codex", LOW)] })],
      ["the account's limits are unavailable", async () => ({ accounts: [account("claudeAgent", LOW, { limitsAvailable: false })] })],
      ["the account has no windows", async () => ({ accounts: [account("claudeAgent", null)] })],
    ];
    for (const [name, usage] of rows) {
      const { result, reads } = await runGate({ usage });
      assert.deepEqual(result, { ok: true }, name);
      assert.equal(reads, 1, `${name}: usage was read`);
    }
  });

  it("doesn't read usage when the pause is off and no --min-session is given", async () => {
    const rows = [
      ["the thread's own both off", { ownPause: { pauseAt: null, pauseAtWeekly: null } }],
      ["--no-pause", { ownPause: ownPauseFromFlags({}, { noPause: "flag" }) }],
      ["--force with no threshold of its own", { ownPause: ownPauseFromFlags({}, { noPause: "force" }) }],
      ["--pause-at off --pause-at-weekly off", { ownPause: ownPauseFromFlags({ "pause-at": "off", "pause-at-weekly": "off" }) }],
      ["the bot's both off", { notifyConfig: { pauseAt: { CoreBot: null }, pauseAtWeekly: { CoreBot: null } } }],
      ["the dispatcher's both off", { settings: { defaultPauseAt: "off", defaultPauseAtWeekly: "off" } }],
    ];
    for (const [name, over] of rows) {
      const { result, reads } = await runGate(over);
      assert.deepEqual(result, { ok: true }, name);
      assert.equal(reads, 0, `${name}: usage not read`);
    }
    // Contrast: one window on, or --min-session with both off, reads usage (and holds on it).
    const contrast = [
      ["only the weekly threshold on", { ownPause: { pauseAt: null } }],
      ["--min-session with both off", { ownPause: { pauseAt: null, pauseAtWeekly: null }, minSession: 20 }],
    ];
    for (const [name, over] of contrast) {
      const { result, reads } = await runGate(over);
      assert.ok(result.hold, name);
      assert.equal(reads, 1, `${name}: usage read`);
    }
  });

  it("below the floor, holds with the same reason, windows and times as the floor check", async () => {
    const rows = [
      // [name, gate input, the floor the check is given, the reason it must give]
      [
        "the dispatcher's defaults",
        {},
        { session: 10, weekly: 2 },
        `Held: claudeAgent/opus under usage floor (five_hour 5% < 10% (resets ${isoIn(2 * HOUR_MS)}), seven_day 1% < 2% (resets ${isoIn(3 * DAY_MS)})); expected start ${isoIn(3 * DAY_MS + 60_000)}`,
      ],
      [
        "--pause-at 20 --pause-at-weekly off",
        { ownPause: ownPauseFromFlags({ "pause-at": "20", "pause-at-weekly": "off" }) },
        { session: 20, weekly: null },
        `Held: claudeAgent/opus under usage floor (five_hour 5% < 20% (resets ${isoIn(2 * HOUR_MS)})); expected start ${isoIn(2 * HOUR_MS + 60_000)}`,
      ],
      [
        "--min-session 30 over the bot's 5-hour 10",
        { notifyConfig: { pauseAt: { CoreBot: 10 }, pauseAtWeekly: { CoreBot: null } }, minSession: 30 },
        { session: 10, weekly: null },
        `Held: claudeAgent/opus under usage floor (five_hour 5% < 30% (resets ${isoIn(2 * HOUR_MS)})); expected start ${isoIn(2 * HOUR_MS + 60_000)}`,
      ],
    ];
    for (const [name, over, floor, reason] of rows) {
      const { result } = await runGate(over);
      const check = checkExplicitLaunchFloor({ accounts: LOW_SUMMARY.accounts, instanceId: "claudeAgent", model: "opus", floor, minSession: over.minSession ?? null, nowMs: NOW });
      assert.equal(check.ok, false, name);
      assert.deepEqual(result, { hold: { reason: check.reason, blockedBy: check.blockedBy, expectedStartAt: check.expectedStartAt, instance: "claudeAgent" } }, name);
      assert.equal(result.hold.reason, reason, name);
    }
  });

  it("judges the first instance of the caller's own fallback, as `a ?? b ?? c`", async () => {
    const usage = async () => ({ accounts: [account("claudeAgent", LOW), account("claude-work", LOW, { driver: "claudeAgent" })] });
    const rows = [
      ["launch: the model's instance first", ["claude-work", "claudeAgent", "claudeAgent"], "claude-work"],
      ["launch: no model instance, --instance next", [undefined, "claude-work", "claudeAgent"], "claude-work"],
      ["next: no --instance, the worker's backend", [undefined, "claudeAgent"], "claudeAgent"],
      ["held launch: no floor instance, no instance, the entry's backend", [null, null, "claudeAgent"], "claudeAgent"],
    ];
    for (const [name, instances, want] of rows) {
      const { result } = await runGate({ usage, instances });
      assert.equal(result.hold?.instance, want, name);
      assert.ok(result.hold.reason.startsWith(`Held: ${want}/opus `), name);
    }
    const { result: none } = await runGate({ usage, instances: [null, "codex"] });
    assert.deepEqual(none, { ok: true }, "an instance with no account never holds");
  });

  it("refuses to run without settings or a usage reader, rather than reading the real settings or never holding", async () => {
    const rows = [
      ["no settings", { settings: undefined }, /settings is required/],
      ["null settings", { settings: null }, /settings is required/],
      ["no usage reader", { readUsage: undefined }, /readUsage must be a function/],
    ];
    for (const [name, over, re] of rows) await assert.rejects(runGate(over), re, name);
  });
});

describe("launch gate: auto pick", () => {
  const belowFloor = [
    { instance: "claudeAgent", model: "opus", windowId: "five_hour", percentLeft: 4, floor: 15, resetsAt: isoIn(3 * HOUR_MS) },
    { instance: "codex", model: "gpt-5.5", windowId: "5h", percentLeft: 2.5, floor: 15, resetsAt: isoIn(1 * HOUR_MS) },
  ];
  const noEligible = (details) => Object.assign(new Error("no eligible candidate"), { code: "no-eligible-candidate", details });

  it("returns the pick when there is one", async () => {
    const picked = { instance: "claudeAgent", model: "opus", effort: "high" };
    assert.deepEqual(await autoPickGate({ pick: async () => picked, difficulty: 3, floor: 15 }), { ok: true, picked });
  });

  it("below the floor, holds with the same reason and times as before", async () => {
    const rows = [
      ["the launch's floor", { floor: 15 }, 15],
      ["the pick's own floor (a held launch's recheck)", {}, 20],
    ];
    for (const [name, over, floor] of rows) {
      const result = await autoPickGate({ pick: async () => { throw noEligible({ floor: 20, belowFloor }); }, difficulty: 3, ...over });
      const expectedStartAt = isoIn(1 * HOUR_MS + 60_000);
      assert.equal(earliestResetStartAt(belowFloor), expectedStartAt, name);
      assert.deepEqual(result, { hold: { reason: buildAutoHoldReason({ difficulty: 3, floor, blockedBy: belowFloor, expectedStartAt }), blockedBy: belowFloor, expectedStartAt, floor } }, name);
      assert.equal(
        result.hold.reason,
        `Held: all difficulty 3 candidates below ${floor}% session floor (claudeAgent/opus five_hour 4% < 15% (resets ${isoIn(3 * HOUR_MS)}), codex/gpt-5.5 5h 2.5% < 15% (resets ${isoIn(1 * HOUR_MS)})); expected start ${expectedStartAt}`,
        name,
      );
    }
  });

  it("throws what it can't hold for: --force, another error, nothing below the floor", async () => {
    const rows = [
      ["--force", noEligible({ floor: 15, belowFloor }), { force: true }],
      ["another error", Object.assign(new Error("bad flags"), { code: "invalid-flags" }), {}],
      ["no candidate below the floor", noEligible({ floor: 15, belowFloor: [] }), {}],
      ["no details", noEligible(undefined), {}],
    ];
    for (const [name, err, over] of rows) {
      await assert.rejects(autoPickGate({ pick: async () => { throw err; }, difficulty: 2, floor: 15, ...over }), (e) => e === err, name);
    }
  });
});

describe("launch gate: the thread's own pause from launch's flags", () => {
  it("parses what was given, and turns both off for --no-pause or a bare --force", () => {
    const rows = [
      ["none given", {}, null, {}],
      ["--pause-at 20", { "pause-at": "20" }, null, { pauseAt: 20 }],
      ["--pause-at 70left", { "pause-at": "70left" }, null, { pauseAt: 70 }],
      ["--pause-at-weekly off", { "pause-at-weekly": "off" }, null, { pauseAtWeekly: null }],
      ["both", { "pause-at": "15", "pause-at-weekly": "3" }, null, { pauseAt: 15, pauseAtWeekly: 3 }],
      ["--no-pause", {}, "flag", { pauseAt: null, pauseAtWeekly: null }],
      ["--force with none of its own", {}, "force", { pauseAt: null, pauseAtWeekly: null }],
    ];
    for (const [name, values, noPause, want] of rows) assert.deepEqual(ownPauseFromFlags(values, { noPause }), want, name);
    assert.throws(() => ownPauseFromFlags({ "pause-at": "70" }), /--pause-at/);
    assert.throws(() => ownPauseFromFlags({ "pause-at-weekly": "abc" }), /--pause-at-weekly/);
  });
});
