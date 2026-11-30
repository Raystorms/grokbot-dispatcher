// Over 400 lines: the low-usage pause is one long flow (ask, wait, compact, wake, resume, and every way it stops), driven through one watcher-core harness.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createWatcherCore } from "../lib/watcher/core/index.js";
import { SNOOZE_INDEFINITE_UNTIL } from "../lib/thread-snooze.js";
import { readNotifyState, writeNotifyState } from "../lib/state/notify-state-store.js";
// The watcher core sends the pause through T3's pause messages, as the t3 backend's events group does.
import { pauseDelivery, pauseMessageCommand, pauseMessageIds } from "../lib/backend/t3/pause-messages.js";
import { pendingWork as t3PendingWork } from "../lib/backend/t3/pending-work.js";
import { START_LAND_MS } from "../lib/watcher/core/pause/phase.js";
import {
  COMPACT_WAIT_MS,
  DEFAULT_PAUSE_AT,
  DEFAULT_PAUSE_AT_WEEKLY,
  lowUsage,
  PAUSE_AT_PLAIN_MAX,
  parsePauseAt,
  PAUSE_CHECK_MS,
  PAUSE_MESSAGE,
  pauseView,
  RESUME_EARLY_MESSAGE,
  RESUME_MARGIN_MS,
  RESUME_MESSAGE,
  RESUME_OFF_MESSAGE,
  BLOCKER_GONE_MS,
  resolvePauseThresholds,
  blockersKnown,
  pauseRecovered,
  usageRecovered,
} from "../lib/usage/pause/policy.js";
import { windowScope } from "../lib/usage/windows.js";
import { nextHint } from "../lib/wake/hints.js";
import { createUsageReader } from "../lib/wake/usage.js";
// The accounts as the t3 backend's wake reader builds them from T3's provider caches (raw usedPercent included).
import { usageAccount } from "../lib/backend/t3/usage.js";
import { parseNotifyConfig, readNotifyConfig, setBotPauseAt, setBotPauseThresholds } from "../lib/state/notify-config.js";
import { parseArgv } from "../lib/cli/parse-args.js";
import { NOTICE_GRACE_MS } from "../lib/watcher/core/constants.js";
import { createPauseController } from "../lib/watcher/core/pause/controller.js";
import { runNotifyCommand } from "../lib/cli/commands/notify.js";
import { withHome } from "./cli-env.js";

const T0 = "2026-10-27T00:00:00.000Z";
const START = Date.parse("2026-10-27T08:00:00.000Z");
const RESET = "2026-10-27T13:00:00.000Z";
const ENTRY = { url: "https://hooks.example/x", key: "Bearer k", header: "Authorization" };

const WEEKLY_RESET = "2026-11-01T00:00:00.000Z";
/** The thread's Claude instance with exactly these windows (`{ id, kind, percentLeft, resetsAt }`): one may be left out. */
const claudeWindows = (...windows) => ({
  at: new Date(START).toISOString(),
  claude: { claudeAgent: { name: "Claude", checkedAt: new Date(START).toISOString(), windows } },
  self: { instanceId: "claudeAgent", provider: "claude" },
});
const fiveHour = (percentLeft, resetsAt = RESET) => ({ id: "five_hour", label: "Session", kind: "session", percentLeft, resetsAt });
const sevenDay = (percentLeft, resetsAt = WEEKLY_RESET) => ({ id: "seven_day", label: "Weekly", kind: "weekly", percentLeft, resetsAt });

const usageBlock = (percentLeft, { resetsAt = RESET, expired = false, weeklyLeft = 80 } = {}) => ({
  at: new Date(START).toISOString(),
  claude: {
    claudeAgent: {
      name: "Claude",
      checkedAt: new Date(START).toISOString(),
      minPercentLeft: expired ? null : percentLeft,
      windows: [
        { id: "five_hour", label: "Session", kind: "session", percentLeft, resetsAt, ...(expired ? { expired: true } : {}) },
        { id: "seven_day", label: "Weekly", kind: "weekly", percentLeft: weeklyLeft, resetsAt: WEEKLY_RESET },
      ],
    },
  },
  self: { instanceId: "claudeAgent", provider: "claude" },
});

describe("low-usage pause: settings and usage", () => {
  it("parses --pause-at as a whole percent of usage left 1-99, or off", () => {
    assert.equal(parsePauseAt("15"), 15);
    assert.equal(parsePauseAt("15%"), 15);
    assert.equal(parsePauseAt("15left"), 15);
    assert.equal(parsePauseAt(String(PAUSE_AT_PLAIN_MAX)), PAUSE_AT_PLAIN_MAX);
    assert.equal(parsePauseAt("off"), null);
    assert.equal(parsePauseAt("0"), null);
    assert.equal(parsePauseAt("0%"), null);
    for (const bad of ["", "100", "100left", "0left", "-3", "12.5", "abc", "left"]) assert.throws(() => parsePauseAt(bad), /Invalid --pause-at/);
    assert.throws(() => parsePauseAt("abc", "--percent"), /Invalid --percent/, "named after the option it came from");
  });

  // 2026-11-18: a thread launched with `--pause-at 90`, meaning "at 90% used", was paused a minute in with 53% left.
  it("refuses a plain --pause-at above 50 (almost always meant as percent used), taking it only as <n>left", () => {
    for (const raw of ["90", "90%", "51"]) {
      assert.throws(
        () => parsePauseAt(raw),
        (e) => e.code === "pause-at-ambiguous" && /percent of usage LEFT/.test(e.message) && e.hint.includes(`--pause-at ${100 - parseInt(raw, 10)}`),
        raw,
      );
    }
    assert.throws(() => parsePauseAt("90", "--percent"), (e) => e.code === "pause-at-ambiguous" && e.hint.startsWith("--percent 10"));
    assert.equal(parsePauseAt("90left"), 90);
    assert.equal(parsePauseAt("90% left"), 90);
    assert.equal(parsePauseAt("90 LEFT"), 90);
  });

  it("resolves the 5-hour and weekly thresholds each on its own: the thread's, else the bot's (any case, null = off), else settings.json, else 10% / 2%", () => {
    const both = (t, config, settings) => {
      const r = resolvePauseThresholds(t, config, settings);
      return [r.session, r.weekly];
    };
    const config = { pauseAt: { corebot: 25, quietbot: null }, pauseAtWeekly: { corebot: 4, weeklyoffbot: null } };
    assert.deepEqual([DEFAULT_PAUSE_AT, DEFAULT_PAUSE_AT_WEEKLY], [10, 2]);
    assert.deepEqual(both({ bot: "Other", threadId: "a" }, undefined), [10, 2], "defaults: 10% on the 5-hour window, 2% on the weekly one");
    assert.deepEqual(both({ bot: "CoreBot", threadId: "a", pauseAt: 15, pauseAtWeekly: 3 }, config), [15, 3]);
    assert.deepEqual(both({ bot: "CoreBot", threadId: "a" }, config), [25, 4], "the bot's defaults");
    assert.deepEqual(both({ bot: "CoreBot", threadId: "a", pauseAt: null }, config), [null, 4], "--pause-at off turns off the 5-hour side only");
    assert.deepEqual(both({ bot: "CoreBot", threadId: "a", pauseAtWeekly: null }, config), [25, null], "--pause-at-weekly off turns off the weekly side only");
    assert.deepEqual(both({ bot: "QuietBot", threadId: "a" }, config), [null, 2], "notify pause-at --off: the weekly side keeps its default");
    assert.deepEqual(both({ bot: "WeeklyOffBot", threadId: "a" }, config), [10, null]);
    // A single value kept before the split (a thread's --pause-at, a bot's notify pause-at) is the 5-hour one.
    assert.deepEqual(both({ bot: "Other", threadId: "a", pauseAt: 10 }, {}), [10, 2], "a thread launched with --pause-at 10 gets the weekly default");
    assert.deepEqual(both({ bot: "OldBot", threadId: "a" }, { pauseAt: { OldBot: 10 } }), [10, 2], "an existing notify pause-at 10 gets the weekly default");
    // Dispatcher-wide, each on its own.
    assert.deepEqual(both({ bot: "Other", threadId: "a" }, config, { defaultPauseAt: 18 }), [18, 2], "defaultPauseAt never sets the weekly one");
    assert.deepEqual(both({ bot: "Other", threadId: "a" }, config, { defaultPauseAtWeekly: 5 }), [10, 5]);
    assert.deepEqual(both({ bot: "Other", threadId: "a" }, config, { defaultPauseAt: null, defaultPauseAtWeekly: "off" }), [null, null]);
    assert.deepEqual(both({ bot: "Other", threadId: "a" }, config, { defaultPauseAt: "off" }), [null, 2]);
    assert.deepEqual(both({ bot: "Other", threadId: "a" }, config, { defaultPauseAtWeekly: 150 }), [10, 2], "an invalid one falls back to its default");
    // Where each came from, for launch --dry-run.
    assert.deepEqual(resolvePauseThresholds({ bot: "CoreBot", pauseAt: 15 }, config, { defaultPauseAtWeekly: 5 }).from, { session: "thread", weekly: "bot" });
    assert.deepEqual(resolvePauseThresholds({ bot: "Other" }, config, { defaultPauseAtWeekly: 5 }).from, { session: "default", weekly: "settings" });

    // Both `--pause-at off` and `--pause-at --off` parse cleanly, and the weekly flag's the same way.
    assert.equal(parseArgv(["launch", "--pause-at", "--off"]).values["pause-at"], "off");
    assert.equal(parsePauseAt(parseArgv(["launch", "--pause-at", "--off"]).values["pause-at"]), null);
    assert.equal(parseArgv(["launch", "--pause-at-weekly", "--off"]).values["pause-at-weekly"], "off");
    assert.equal(parseArgv(["notify", "pause-at", "--bot", "CoreBot", "--weekly", "--off"]).values.weekly, "off");
    assert.equal(parseArgv(["notify", "pause-at", "--bot", "CoreBot", "--weekly", "--off"]).flags.off, undefined, "the --off is the weekly one's");
  });

  it("applies the over-50 and <n>left rules to --pause-at-weekly too, named after its own flag", () => {
    assert.equal(parsePauseAt("3", "--pause-at-weekly"), 3);
    assert.equal(parsePauseAt("60left", "--pause-at-weekly"), 60);
    assert.throws(() => parsePauseAt("98", "--pause-at-weekly"), (e) => e.code === "pause-at-ambiguous" && e.hint.startsWith("--pause-at-weekly 2"));
    assert.throws(() => parsePauseAt("x", "--pause-at-weekly"), /Invalid --pause-at-weekly/);
  });

  it("keeps valid per-bot defaults and explicit null (off) from notify.json", () => {
    const config = parseNotifyConfig(JSON.stringify({ bots: {}, pauseAt: { CoreBot: 20, OffBot: null, Bad: 150, Text: "10" }, pauseAtWeekly: { CoreBot: 3, OffBot: null, Bad: 0 } }));
    assert.deepEqual(config.pauseAt, { CoreBot: 20, OffBot: null });
    assert.deepEqual(config.pauseAtWeekly, { CoreBot: 3, OffBot: null });
    const dir = mkdtempSync(path.join(tmpdir(), "gd-pause-cfg-"));
    try {
      const configFile = path.join(dir, "notify.json");
      assert.equal(setBotPauseAt("CoreBot", null, { configFile }), null);
      assert.equal(resolvePauseThresholds({ bot: "CoreBot", threadId: "a" }, { pauseAt: { CoreBot: null } }).session, null);
      // The weekly one is its own section; setting it leaves the 5-hour one as it was.
      assert.equal(setBotPauseAt("corebot", 3, { configFile }, { weekly: true }), 3);
      const read = readNotifyConfig({ configFile });
      assert.deepEqual([read.pauseAt, read.pauseAtWeekly], [{ CoreBot: null }, { corebot: 3 }]);
      assert.deepEqual(Object.values(resolvePauseThresholds({ bot: "CoreBot" }, read)).slice(0, 2), [null, 3]);
      // `notify pause-at --percent 12 --weekly 4`: both in one write, so it is never half saved; one left out stays.
      let writes = 0;
      setBotPauseThresholds("CoreBot", { pauseAt: 12, pauseAtWeekly: 4 }, { configFile, secureSecretFile: () => writes++ });
      assert.equal(writes, 1);
      const both = readNotifyConfig({ configFile });
      assert.deepEqual([both.pauseAt, both.pauseAtWeekly], [{ CoreBot: 12 }, { CoreBot: 4 }]);
      setBotPauseThresholds("CoreBot", { pauseAtWeekly: null }, { configFile });
      const weeklyOff = readNotifyConfig({ configFile });
      assert.deepEqual([weeklyOff.pauseAt, weeklyOff.pauseAtWeekly], [{ CoreBot: 12 }, { CoreBot: null }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("notify pause-at sets the 5-hour default, the weekly one (--weekly), or both, and lists both", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "gd-pause-notify-"));
    try {
      await withHome(home, async () => {
        const notify = (values, flags = {}) => runNotifyCommand("pause-at", { values: { bot: "CoreBot", ...values }, flags });
        // The single form keeps its meaning: the 5-hour window's.
        assert.deepEqual(Object.keys(await notify({ percent: "10" })).sort(), ["bot", "configPath", "ok", "pauseAt"]);
        assert.equal((await notify({ weekly: "3" })).pauseAtWeekly, 3);
        const both = await notify({ percent: "12" , weekly: "off" });
        assert.deepEqual([both.pauseAt, both.pauseAtWeekly], [12, null]);
        assert.equal((await notify({ weekly: "4" }, { off: true })).pauseAt, null, "--off is the 5-hour one's");
        const listed = await runNotifyCommand("list", { values: {}, flags: {} });
        assert.deepEqual([listed.pauseAt, listed.pauseAtWeekly], [{ CoreBot: null }, { CoreBot: 4 }]);
        await assert.rejects(notify({}), /--weekly <1-99\|off>/);
        await assert.rejects(notify({ weekly: "98" }), (e) => e.code === "pause-at-ambiguous" && e.hint.startsWith("--weekly 2"));
        await assert.rejects(notify({ percent: "5", weekly: "x" }), /Invalid --weekly/);
        assert.deepEqual((await runNotifyCommand("list", { values: {}, flags: {} })).pauseAt, { CoreBot: null }, "a refused call changes neither");
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("judges only the usage windows that apply to the thread's model (Antigravity Gemini vs 3p)", () => {
    const agUsage = {
      at: new Date(START).toISOString(),
      antigravity: {
        antigravity: {
          name: "Antigravity",
          checkedAt: new Date(START).toISOString(),
          minPercentLeft: 3,
          windows: [
            { id: "gemini-5h", label: "Gemini 5h", kind: "session", percentLeft: 45, resetsAt: "2026-10-27T14:00:00.000Z" },
            { id: "gemini-weekly", label: "Gemini Weekly", kind: "weekly", percentLeft: 60, resetsAt: "2026-11-01T00:00:00.000Z" },
            { id: "3p-5h", label: "3p 5h", kind: "session", percentLeft: 3, resetsAt: "2026-10-27T11:00:00.000Z" },
            { id: "3p-weekly", label: "3p Weekly", kind: "weekly", percentLeft: 50, resetsAt: "2026-11-01T00:00:00.000Z" },
          ],
        },
      },
      self: { instanceId: "antigravity", provider: "antigravity" },
    };
    // Gemini model ignores low 3p-5h window (3%) and does NOT pause!
    assert.equal(lowUsage(agUsage, 10, { instanceId: "antigravity", model: "gemini-4-neon" }), null);
    assert.equal(usageRecovered(agUsage, 10, { instanceId: "antigravity", model: "gemini-4-neon" }), true);

    // Claude/GPT model on Antigravity DOES pause on 3p-5h (3%) and resumes at 3p-5h's reset time.
    const claudeLow = lowUsage(agUsage, 10, { instanceId: "antigravity", model: "claude-sonnet-5-5" });
    assert.equal(claudeLow.percentLeft, 3);
    assert.equal(claudeLow.resetAt, "2026-10-27T11:00:00.000Z");
    assert.deepEqual(claudeLow.windows.map((w) => w.id), ["3p-5h"]);
    assert.equal(usageRecovered(agUsage, 10, { instanceId: "antigravity", model: "claude-sonnet-5-5" }), false);

    // Native Codex multi-snapshot prefixed window IDs (`<limit>:primary`, `<limit>:secondary`) still trigger pause & recovery.
    const codexPrefixed = {
      at: new Date(START).toISOString(),
      codex: {
        codex: {
          name: "Codex",
          checkedAt: new Date(START).toISOString(),
          minPercentLeft: 4,
          windows: [
            { id: "codex_pro:primary", label: "5h", kind: "session", percentLeft: 4, resetsAt: "2026-10-27T12:00:00.000Z" },
            { id: "codex_pro:secondary", label: "Weekly", kind: "weekly", percentLeft: 70, resetsAt: "2026-11-01T00:00:00.000Z" },
          ],
        },
      },
      self: { instanceId: "codex", provider: "codex" },
    };
    const codexLow = lowUsage(codexPrefixed, 10, { instanceId: "codex", model: "gpt-6.2-sol" });
    assert.equal(codexLow.percentLeft, 4);
    assert.equal(codexLow.windows[0].id, "codex_pro:primary");
    assert.equal(usageRecovered(codexPrefixed, 10, { instanceId: "codex", model: "gpt-6.2-sol" }), false);
  });

  it("finds the thread's instance below the threshold, with the latest reset of the low windows", () => {
    assert.deepEqual(lowUsage(usageBlock(12), 20), {
      percentLeft: 12,
      resetAt: RESET,
      windows: [{ id: "five_hour", label: "Session", kind: "session", scope: "session", pauseAt: 20, percentLeft: 12, resetsAt: RESET }],
    });
    assert.equal(lowUsage(usageBlock(20), 20), null, "at the threshold is not below it");
    assert.equal(lowUsage(usageBlock(5, { expired: true }), 20), null, "a window past its reset doesn't count");
    assert.equal(lowUsage(usageBlock(5, { resetsAt: null }), 20).resetAt, null);
    assert.equal(lowUsage({ at: T0, error: "timeout" }, 20), null, "unknown usage never pauses");
    assert.equal(lowUsage({ ...usageBlock(5), self: { instanceId: "codex", provider: null } }, 20), null);
  });
});

describe("low-usage pause: 5-hour and weekly thresholds", () => {
  const TH = { session: 10, weekly: 2 };

  it("judges the weekly window against the weekly threshold and the 5-hour one against the 5-hour threshold", () => {
    // Today's case: weekly at 11% left keeps working (it is not under 2%), where one 10% threshold would have paused it.
    assert.equal(lowUsage(usageBlock(60, { weeklyLeft: 11 }), TH), null);
    assert.equal(lowUsage(usageBlock(60, { weeklyLeft: 5 }), TH), null, "5% weekly is above 2%");
    assert.notEqual(lowUsage(usageBlock(60, { weeklyLeft: 5 }), 10), null, "a single number still applies to every window");
    const weekly = lowUsage(usageBlock(60, { weeklyLeft: 1 }), TH);
    assert.deepEqual(weekly.windows.map((w) => [w.id, w.scope, w.pauseAt]), [["seven_day", "weekly", 2]]);
    assert.equal(weekly.resetAt, WEEKLY_RESET);
    const session = lowUsage(usageBlock(9, { weeklyLeft: 11 }), TH);
    assert.deepEqual(session.windows.map((w) => [w.id, w.scope, w.pauseAt]), [["five_hour", "session", 10]]);
    assert.equal(session.resetAt, RESET);
    // Both low: the weekly one decides the resume (the later reset) and comes first.
    const bothLow = lowUsage(usageBlock(9, { weeklyLeft: 1 }), TH);
    assert.deepEqual(bothLow.windows.map((w) => w.scope), ["weekly", "session"]);
    assert.equal(bothLow.resetAt, WEEKLY_RESET);
    assert.equal(bothLow.percentLeft, 1);
    // A side turned off never pauses.
    assert.equal(lowUsage(usageBlock(60, { weeklyLeft: 1 }), { session: 10, weekly: null }), null);
    assert.equal(lowUsage(usageBlock(5), { session: null, weekly: 2 }), null);
    assert.equal(lowUsage(usageBlock(5), { session: null, weekly: null }), null);
    assert.equal(usageRecovered(usageBlock(60, { weeklyLeft: 11 }), TH), true);
    assert.equal(usageRecovered(usageBlock(60, { weeklyLeft: 1 }), TH), false);
  });

  it("ends a pause early only once every window that tripped it is in the usage and back at or above its threshold", () => {
    const weeklyPause = { windows: [{ id: "seven_day", scope: "weekly", pauseAt: 2, percentLeft: 1 }] };
    assert.equal(pauseRecovered(usageBlock(60, { weeklyLeft: 11 }), weeklyPause, TH), true);
    assert.equal(pauseRecovered(usageBlock(60, { weeklyLeft: 1 }), weeklyPause, TH), false);
    // A read that shows only the 5-hour window is no evidence the weekly one recovered.
    const sessionOnly = usageBlock(60);
    sessionOnly.claude.claudeAgent.windows = sessionOnly.claude.claudeAgent.windows.filter((w) => w.id === "five_hour");
    assert.equal(usageRecovered(sessionOnly, TH), true, "the plain check would have taken it");
    assert.equal(pauseRecovered(sessionOnly, weeklyPause, TH), false);
    const unknownWeekly = usageBlock(60, { weeklyLeft: null });
    assert.equal(pauseRecovered(unknownWeekly, weeklyPause, TH), false, "a weekly window with no number is not known");
    assert.equal(pauseRecovered({ at: T0, error: "timeout" }, weeklyPause, TH), false);
  });

  it("never lets a window turned off since hold a pause, nor an unreadable one that is still on", () => {
    const weeklyPause = { instanceId: "claudeAgent", windows: [{ id: "seven_day", scope: "weekly", pauseAt: 2, percentLeft: 1 }] };
    const sessionOnly = claudeWindows(fiveHour(60));
    assert.equal(blockersKnown(sessionOnly, weeklyPause, TH), false);
    assert.equal(pauseRecovered(sessionOnly, weeklyPause, TH), false, "weekly still on and not in the read: no evidence");
    // `pause-at --weekly off`: the weekly window holds it no more, read or not.
    assert.equal(blockersKnown(sessionOnly, weeklyPause, { session: 10, weekly: null }), true);
    assert.equal(pauseRecovered(sessionOnly, weeklyPause, { session: 10, weekly: null }), true);
    assert.equal(pauseRecovered(claudeWindows(), weeklyPause, { session: 10, weekly: null }), false, "a read with no window says nothing of the 5-hour one, still on");
    assert.equal(pauseRecovered({ at: T0, error: "timeout" }, weeklyPause, { session: 10, weekly: null }), false, "nor does a read that failed");
    assert.equal(pauseRecovered(claudeWindows(fiveHour(5)), weeklyPause, { session: 10, weekly: null }), false, "but a known window under its own still holds it");
    assert.equal(pauseRecovered({ at: T0, error: "timeout" }, weeklyPause, { session: null, weekly: null }), true, "no threshold on at all: nothing to wait for");
    // A pause kept before the split (no scope on its windows) is classified as the check would now.
    const legacy = { instanceId: "claudeAgent", windows: [{ id: "seven_day", kind: "weekly", percentLeft: 9 }] };
    assert.equal(pauseRecovered(sessionOnly, legacy, { session: 10, weekly: null }), true);
    assert.equal(pauseRecovered(sessionOnly, legacy, TH), false);
  });

  it("keeps every window in the pause's own (exact) read, so a breach isn't cut by the wake's four-window cap", async () => {
    const window = (id, kind, usedPercent, resetsAt) => ({ id, label: id, kind, usedPercent, resetsAt });
    const provider = {
      driver: "claudeAgent",
      auth: { status: "authenticated" },
      usageLimits: {
        checkedAt: new Date(START).toISOString(),
        windows: [
          window("five_hour", "session", 91, RESET),
          window("seven_day", "weekly", 94, WEEKLY_RESET),
          window("seven_day_opus", "weekly", 97, WEEKLY_RESET),
          window("seven_day_sonnet", "weekly", 96, WEEKLY_RESET),
          window("seven_day_oauth_apps", "weekly", 95, WEEKLY_RESET),
        ],
      },
    };
    const reader = createUsageReader({ read: async () => [usageAccount(provider, "claudeAgent")], now: () => START });
    const shown = await reader.forWake("claudeAgent");
    assert.equal(shown.claude.claudeAgent.windows.length, 4, "the wake keeps its four tightest windows");
    assert.equal(shown.claude.claudeAgent.windows.some((w) => w.id === "five_hour"), false, "…which leave the 5-hour one out");
    const exact = await reader.forWake("claudeAgent", { exact: true });
    assert.equal(exact.claude.claudeAgent.windows.length, 5);
    assert.deepEqual(lowUsage(exact, TH).windows.map((w) => [w.id, w.scope, w.pauseAt]), [["five_hour", "session", 10]], "9% is under the 5-hour 10%");
    // Through the watcher: asked to wrap up on the 5-hour window.
    const t = setup({ pauseAt: 10, usageForWake: reader.forWake });
    await t.show(running("run_1"));
    assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE]);
    assert.deepEqual([t.state.pauses.a.pauseWindow, t.state.pauses.a.pauseAt, t.state.pauses.a.percentLeft], ["session", 10, 9]);
  });

  it("judges the pause by unrounded usage from the real reader: 1.5% weekly left is under 2%, though a wake shows 2%", async () => {
    const provider = {
      driver: "claudeAgent",
      auth: { status: "authenticated" },
      usageLimits: {
        checkedAt: new Date(START).toISOString(),
        windows: [
          { id: "five_hour", label: "Session", kind: "session", usedPercent: 40, resetsAt: RESET },
          { id: "seven_day", label: "Weekly", kind: "weekly", usedPercent: 98.5, resetsAt: WEEKLY_RESET },
        ],
      },
    };
    const reader = createUsageReader({ read: async () => [usageAccount(provider, "claudeAgent")], now: () => START });
    const shown = await reader.forWake("claudeAgent");
    assert.equal(shown.claude.claudeAgent.windows[1].percentLeft, 2, "the wake's block is rounded");
    assert.equal(lowUsage(shown, TH), null, "which would read as not under 2%");
    const exact = await reader.forWake("claudeAgent", { exact: true });
    assert.equal(exact.claude.claudeAgent.windows[1].percentLeft, 1.5);
    // Compared unrounded, reported to one decimal: 100 - 91.6 is 8.400000000000006.
    const ragged = lowUsage(claudeWindows(fiveHour(100 - 91.6)), TH);
    assert.deepEqual([ragged.percentLeft, ragged.windows[0].percentLeft], [8.4, 8.4]);
    assert.deepEqual(lowUsage(exact, TH).windows.map((w) => [w.id, w.percentLeft]), [["seven_day", 1.5]]);
  });

  it("maps every provider's windows: the model mapping first, then the window's kind, then a weekly-looking id; anything else follows the 5-hour threshold", () => {
    const scope = (w, instanceId, model) => windowScope(w, { instanceId, model });
    assert.equal(scope({ id: "seven_day" }, "claudeAgent"), "weekly");
    assert.equal(scope({ id: "five_hour" }, "claudeAgent"), "session");
    assert.equal(scope({ id: "codex_pro:secondary", kind: "session" }, "codex"), "weekly", "the mapping wins over a kind");
    assert.equal(scope({ id: "primary" }, "codex"), "session");
    assert.equal(scope({ id: "gemini-weekly" }, "antigravity", "gemini-4-neon"), "weekly");
    assert.equal(scope({ id: "3p-weekly" }, "antigravity", "claude-sonnet-5-5"), "weekly");
    // No mapping (an instance the dispatcher has no table for): the kind, then the id.
    assert.equal(scope({ id: "w1", kind: "weekly" }, "someProvider"), "weekly");
    assert.equal(scope({ id: "pool-weekly", kind: "session" }, "someProvider"), "weekly", "a weekly-looking id is weekly whatever other kind it reports");
    assert.equal(scope({ id: "weekly", kind: "session" }, "someProvider"), "weekly");
    assert.equal(scope({ id: "pool-5h", kind: "session" }, "someProvider"), "session");
    assert.equal(scope({ id: "pool-weekly" }, "someProvider"), "weekly");
    assert.equal(scope({ id: "monthly", kind: "monthly" }, "someProvider"), "session", "a kind neither 5-hour nor weekly follows the 5-hour threshold");
    assert.equal(scope({ id: "x" }, "someProvider"), "session");
    const other = {
      at: new Date(START).toISOString(),
      someProvider: {
        someProvider: {
          windows: [
            { id: "monthly", kind: "monthly", percentLeft: 8, resetsAt: "2026-11-20T00:00:00.000Z" },
            { id: "w", kind: "weekly", percentLeft: 3, resetsAt: WEEKLY_RESET },
          ],
        },
      },
      self: { instanceId: "someProvider", provider: "someProvider" },
    };
    assert.deepEqual(lowUsage(other, TH).windows.map((w) => [w.id, w.scope, w.pauseAt]), [["monthly", "session", 10]]);
  });
});

/** A running thread, as the shell shows it. */
function running(runId, extra = {}) {
  return {
    id: "a",
    projectId: "p",
    title: "CoreBot · work",
    providerInstanceId: "claudeAgent",
    status: "running",
    activeRunId: runId,
    latestRunId: runId,
    latestRunStartedAt: new Date(START - 60_000).toISOString(),
    latestRunCompletedAt: null,
    pendingRuntimeRequest: null,
    settledAt: null,
    archivedAt: null,
    ...extra,
  };
}
function ended(runId, status = "completed", atMs = START, extra = {}) {
  return { ...running(runId), status, activeRunId: null, latestRunCompletedAt: new Date(atMs).toISOString(), ...extra };
}

/** Projection whose provider can steer the active run (Claude and Codex both can). `runs`: runs a test lists itself. */
function projectionFor(live, { steer = true, runs = [] } = {}) {
  const active = live.activeRunId;
  const listed = runs.find((r) => r.id === active);
  return {
    thread: { id: "a" },
    runs: [...runs.filter((r) => r !== listed), ...(active ? [{ ...listed, id: active, status: "running", providerThreadId: "pt" }] : [])],
    providerThreads: [{ id: "pt", providerSessionId: "ps" }],
    providerSessions: [{ id: "ps", capabilities: { turns: { supportsActiveSteering: steer, supportsQueuedMessages: true } } }],
    visibleTurnItems: [],
    turnItems: [],
    runtimeRequests: live.pendingRuntimeRequest?.id ? [{ id: live.pendingRuntimeRequest.id, kind: "command", status: "pending" }] : [],
  };
}

/**
 * A watcher core with one tracked thread, sending through T3's pause messages; `messages` replaces them
 * with another backend's ({ messageIds, deliveryFor, sendMessage }).
 * The tests read `t.state` (the core's notify state, `pauses` and `threads`) directly: the core keeps it in memory
 * here and never writes the state file that pauseView reads, and the wake records are what the planner decided.
 */
function setup({ usageForWake, own = () => ({}), pauseAt = 20, pauseAtWeekly, weeklyLeft = () => 80, percentLeft = () => 12, dryRun = false, state, takeovers = {}, threshold, lastReadAt, steer = true, failCompact = false, failAsks = 0, gate, usageGate, hangCompact = false, messages, wakeDefaults = { wakePolicy: "all" }, failResume = false, pendingWork, projection } = {}) {
  /** Runs that ended, as the projection shows them (for a hidden run's end). */
  const pastRuns = [];
  let clock = START;
  let live = running("run_1");
  const posts = [];
  const logs = [];
  const dispatched = [];
  const recorded = [];
  const st = state ?? { createdAt: T0, threads: {} };
  const core = createWatcherCore({
    // Today's wake behaviour (every end at once, every unread wake re-sent) unless a test asks for `act`.
    wakeDefaults,
    ...(pendingWork ? { pendingWork } : {}),
    state: st,
    baseline: false,
    persist: () => {},
    readTracked: () => [{ bot: "CoreBot", threadId: "a", ...(threshold === undefined ? { pauseAt } : {}), ...(pauseAtWeekly !== undefined ? { pauseAtWeekly } : {}), ...own() }],
    readConfig: () => ({ bots: dryRun ? {} : { CoreBot: ENTRY }, ...(threshold !== undefined ? { pauseAt: { CoreBot: threshold } } : {}) }),
    post: async (entry, payload) => {
      posts.push(payload);
      return { ok: true, status: 200, attempts: 1 };
    },
    log: (event, fields) => logs.push({ event, ...fields }),
    dryRun,
    now: () => clock,
    usageForWake:
      usageForWake ??
      (async () => {
        if (usageGate?.promise) await usageGate.promise;
        return usageBlock(percentLeft(), { weeklyLeft: weeklyLeft() });
      }),
    fetchProjection: async () => {
      if (gate) await gate.promise;
      return projection ? projection(live, pastRuns) : projectionFor(live, { steer, runs: pastRuns });
    },
    messageIds: pauseMessageIds,
    deliveryFor: async (projection) => pauseDelivery(projection),
    sendMessage: async (threadId, message) => {
      const command = pauseMessageCommand(threadId, message);
      if (failCompact && command.text === "/compact") throw new Error("This provider does not support context compaction.");
      if (hangCompact && command.text === "/compact") {
        dispatched.push(command);
        return new Promise(() => {});
      }
      if (failResume && command.text === RESUME_MESSAGE) throw new Error("socket closed");
      if (command.text === PAUSE_MESSAGE && failAsks > 0) {
        failAsks--;
        throw new Error("socket closed");
      }
      // The message must already be in the bot's sent log when it reaches T3.
      if (command.type === "message.dispatch") assert.ok(recorded.includes(command.messageId), "recorded before dispatch");
      dispatched.push(command);
      return { sequence: dispatched.length };
    },
    ...messages,
    recordSent: (bot, threadId, messageId) => recorded.push(messageId),
    readSent: () => ({ messages: new Map(recorded.map((id) => [id, "CoreBot"])) }),
    readTakeovers: () => ({ threads: takeovers }),
    updateTakeover: () => null,
    lastReadAt: lastReadAt ?? (() => null),
    later: () => {},
  });
  const flush = async () => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  };
  const show = async (thread) => {
    live = thread;
    core.applyHttpSnapshot({ threads: [thread] });
    await core.evaluate();
    await flush();
  };
  /** Like show, without waiting for the deliveries it starts (they may wait on a gated usage read). */
  const glance = async (thread) => {
    live = thread;
    core.applyHttpSnapshot({ threads: [thread] });
    void core.evaluate();
    await flush();
  };
  return {
    core,
    posts,
    logs,
    dispatched,
    recorded,
    state: st,
    show,
    glance,
    flush,
    advance: (ms) => (clock += ms),
    now: () => clock,
    pastRuns,
    /** Hold the projection reads on `g.promise` (null: no more). */
    setGate: (g) => (gate = g),
  };
}

const texts = (dispatched) => dispatched.map((c) => c.text);

describe("low-usage pause: the watcher", () => {
  it("sends through any backend: its own ids, and its delivery handed back as it came", async () => {
    let n = 0;
    const sent = [];
    const projections = [];
    const t = setup({
      messages: {
        messageIds: () => ({ commandId: `cmd-${++n}`, messageId: `msg-${n}` }),
        deliveryFor: async (projection) => (projections.push(projection), { mode: "steer", delivery: { into: "turn" } }),
        sendMessage: async (threadId, message) => sent.push({ threadId, ...message }),
      },
    });
    await t.show(running("run_1"));
    assert.equal(projections.length, 1, "asked how to reach the turn, with the thread's projection");
    assert.deepEqual(sent, [{ threadId: "a", text: PAUSE_MESSAGE, commandId: "cmd-1", messageId: "msg-1", kind: "pause", delivery: { into: "turn" } }]);
    assert.deepEqual(t.recorded, ["msg-1"], "in the sent log first");
    assert.equal(t.state.pauses.a.asked, "steer");
    await t.show(ended("run_1", "completed", t.now()));
    assert.deepEqual(sent[1], { threadId: "a", text: "/compact", commandId: "cmd-2", messageId: "msg-2" }, "no delivery: it starts a turn now");
  });

  it("starts no pause while the backend can't judge the turn yet, and none for a turn that can't take the ask", async () => {
    let mode = "held";
    const sent = [];
    const t = setup({
      messages: {
        messageIds: () => ({ commandId: "c", messageId: "m" }),
        deliveryFor: async () => ({ mode, ...(mode === "queue" ? { delivery: { after: "turn" } } : {}) }),
        sendMessage: async (threadId, message) => sent.push(message),
      },
    });
    await t.show(running("run_1"));
    assert.deepEqual(sent, []);
    assert.equal(t.state.pauses.a, undefined, "nothing kept yet");
    // Not now (a question, or a run still starting): looked at again, and asked once it can be.
    mode = "steer";
    t.advance(60_000);
    await t.show(running("run_1"));
    assert.deepEqual(sent.map((m) => m.text), [PAUSE_MESSAGE], "asked once the turn could take it");
    sent.length = 0;
    await t.show(ended("run_1", "failed", t.now()));
    // A turn that can't take it is never asked, and is looked at once per run.
    mode = "none";
    t.advance(60_000);
    await t.show(running("run_2"));
    t.advance(60_000);
    await t.show(running("run_2"));
    assert.deepEqual(sent, []);
    assert.equal(t.state.pauses.a, undefined, "no pause it can't ask for");
    assert.deepEqual(t.logs.filter((l) => l.event === "pause-not-asked").map((l) => [l.runId, l.reason]), [["run_2", "cannot-steer"]]);
    // A backend that could only queue it behind the turn is not asked either: the message would start after the turn.
    mode = "queue";
    t.advance(60_000);
    await t.show(running("run_3"));
    assert.deepEqual(sent, []);
    assert.equal(t.state.pauses.a, undefined);
    assert.deepEqual(t.logs.filter((l) => l.event === "pause-not-asked").map((l) => l.runId), ["run_2", "run_3"]);
    // The turn's end is its own.
    await t.show(ended("run_3", "completed", t.now()));
    assert.deepEqual(t.posts.map((p) => p.status), ["failed", "completed"]);
    assert.deepEqual(sent, [], "nothing compacted");
  });

  it("forgets a thread's last usage look once the thread is gone, so one that comes back is looked at again at once", async () => {
    let reads = 0;
    const t = setup({
      percentLeft: () => {
        reads++;
        return 80;
      },
    });
    await t.show(running("run_1"));
    assert.equal(reads, 1);
    await t.show(running("run_1"));
    assert.equal(reads, 1, "not again within PAUSE_CHECK_MS");
    await t.show(running("run_1", { deletedAt: new Date(t.now()).toISOString() }));
    await t.show(running("run_1"));
    assert.equal(reads, 2, "its last look went with it");
    assert.deepEqual(t.dispatched, []);
  });

  it("asks once, waits for the turn however long it takes, compacts, wakes paused-low-usage and resumes at the reset", async () => {
    const t = setup();
    await t.show(running("run_1"));
    assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE]);
    assert.deepEqual(t.dispatched[0].dispatchMode, { type: "steer_active", targetRunId: "run_1" }, "steered into the running turn");
    assert.equal(t.state.pauses.a.phase, "asked");

    // Hours go by with the turn still running and usage still low: nothing more is sent, nothing is stopped.
    for (let i = 0; i < 6; i++) {
      t.advance(60 * 60_000);
      await t.show(running("run_1"));
    }
    assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE], "asked only once");
    assert.ok(t.dispatched.every((c) => c.type === "message.dispatch"), "never an interrupt or a session stop");
    assert.equal(t.posts.length, 0);

    // The turn ends: compacted at once, the completed wake waits for the pause wake.
    const endMs = t.now();
    await t.show(ended("run_1", "completed", endMs));
    assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE, "/compact"]);
    assert.deepEqual(t.dispatched[1].dispatchMode, { type: "start_immediately" });
    assert.equal(t.posts.length, 0, "no completed wake for the paused turn");

    // The compaction runs and ends.
    await t.show(running("run_2"));
    await t.show(ended("run_2", "completed", endMs + 30_000));
    assert.equal(t.posts.length, 1);
    const wake = t.posts[0];
    assert.equal(wake.status, "paused-low-usage");
    assert.equal(wake.reason, "paused-low-usage");
    assert.equal(wake.resetAt, RESET);
    assert.equal(wake.resumeAt, new Date(Date.parse(RESET) + RESUME_MARGIN_MS).toISOString());
    assert.equal(wake.pauseAt, 20);
    assert.equal(wake.pauseWindow, "5-hour", "says which window tripped");
    assert.equal(wake.percentLeft, 12);
    assert.deepEqual(wake.lowWindows, [{ window: "5-hour", id: "five_hour", label: "Session", percentLeft: 12, pauseAt: 20, resetsAt: RESET }]);
    assert.equal(wake.compacted, true);
    assert.equal(wake.result.runId, "run_1", "the result is the paused turn's");
    assert.equal(t.state.threads.a.key, "paused-low-usage:run_1");
    assert.equal(t.state.threads.a.covers, "completed:run_2");

    // Nothing else goes out for the compaction's end.
    await t.show(ended("run_2", "completed", endMs + 30_000));
    assert.equal(t.posts.length, 1);

    // At the reset (plus the margin) it is resumed, once.
    t.advance(Date.parse(RESET) + RESUME_MARGIN_MS - t.now());
    await t.show(ended("run_2", "completed", endMs + 30_000));
    assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE, "/compact", RESUME_MESSAGE]);
    assert.equal(t.state.pauses.a, undefined);
    assert.ok(t.recorded.length === 3, "every message the watcher sent is in the bot's sent log");
    await t.show(ended("run_2", "completed", endMs + 30_000));
    assert.equal(t.dispatched.length, 3);
  });

  it("pauses on the weekly window only once it is under the weekly threshold, and says so in the wake", async () => {
    let weekly = 11;
    const t = setup({ pauseAt: 10, percentLeft: () => 60, weeklyLeft: () => weekly });
    await t.show(running("run_1"));
    assert.deepEqual(t.dispatched, [], "11% weekly is above the 2% weekly default: keeps working");
    weekly = 2.5;
    t.advance(PAUSE_CHECK_MS);
    await t.show(running("run_1"));
    assert.deepEqual(t.dispatched, [], "still above 2%");
    weekly = 1.5;
    t.advance(PAUSE_CHECK_MS);
    await t.show(running("run_1"));
    assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE]);
    assert.deepEqual(t.state.pauses.a.thresholds, { session: 10, weekly: 2 });
    assert.deepEqual(
      t.logs.filter((l) => l.event === "pause-low-usage").map((l) => [l.pauseWindow, l.pauseAt, l.windowId]),
      [["weekly", 2, "seven_day"]],
    );
    const endMs = t.now();
    await t.show(ended("run_1", "completed", endMs));
    await t.show(running("run_2"));
    await t.show(ended("run_2", "completed", endMs + 30_000));
    const wake = t.posts[0];
    assert.equal(wake.status, "paused-low-usage");
    assert.deepEqual([wake.pauseWindow, wake.pauseAt, wake.percentLeft, wake.resetAt], ["weekly", 2, 1.5, WEEKLY_RESET]);
    assert.equal(nextHint(wake), `paused (weekly under 2%): resumes at ${wake.resumeAt}`);
  });

  it("the watcher asks the reader for unrounded usage: 1.5% weekly left pauses, and keeps a paused thread waiting", async () => {
    let weeklyUsed = 98.5;
    const provider = () => ({
      driver: "claudeAgent",
      auth: { status: "authenticated" },
      usageLimits: {
        checkedAt: new Date(START).toISOString(),
        windows: [
          { id: "five_hour", label: "Session", kind: "session", usedPercent: 40, resetsAt: RESET },
          { id: "seven_day", label: "Weekly", kind: "weekly", usedPercent: weeklyUsed, resetsAt: WEEKLY_RESET },
        ],
      },
    });
    // No cache between reads here, so each look sees the usage as the test sets it.
    const reader = createUsageReader({ read: async () => [usageAccount(provider(), "claudeAgent")], ttlMs: 0, now: () => START });
    let mine = {};
    // The thread's own weekly threshold of 2% (--pause-at-weekly 2), so it can be lowered below.
    const t = setup({ pauseAt: 10, pauseAtWeekly: 2, own: () => mine, usageForWake: reader.forWake });
    await t.show(running("run_1"));
    assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE], "1.5% is under the 2% weekly threshold");
    assert.deepEqual([t.state.pauses.a.pauseWindow, t.state.pauses.a.percentLeft], ["weekly", 1.5]);
    const endMs = t.now();
    await t.show(ended("run_1", "completed", endMs));
    await t.show(running("run_2"));
    await t.show(ended("run_2", "completed", endMs + 30_000));
    assert.equal(t.posts[0].status, "paused-low-usage");
    // Still 1.5% (shown as 2% on a wake): it keeps waiting.
    t.advance(PAUSE_CHECK_MS);
    await t.show(ended("run_2", "completed", endMs + 30_000));
    assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE, "/compact"]);
    // 2.4% is at or above 2%, but by itself, before the weekly reset: it would only go under again on the next run.
    weeklyUsed = 97.6;
    t.advance(PAUSE_CHECK_MS);
    await t.show(ended("run_2", "completed", endMs + 30_000));
    assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE, "/compact"], "an unchanged threshold waits for the reset");
    // The weekly threshold lowered to 1% (pause-at --weekly 1): resumed on the next look.
    weeklyUsed = 98.5;
    mine = { pauseAtWeekly: 1 };
    t.advance(PAUSE_CHECK_MS);
    await t.show(ended("run_2", "completed", endMs + 30_000));
    assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE, "/compact", RESUME_EARLY_MESSAGE], "1.5% is at or above a 1% threshold");
  });

  it("during a 5-hour pause, a weekly window that goes low moves the resume to its reset, and the 5-hour reset itself checks usage first", async () => {
    let weekly = 50;
    let session = 5;
    const t = setup({ pauseAt: 10, percentLeft: () => session, weeklyLeft: () => weekly });
    await t.show(running("run_1"));
    const endMs = t.now();
    await t.show(ended("run_1", "completed", endMs));
    await t.show(running("run_2"));
    await t.show(ended("run_2", "completed", endMs + 30_000));
    assert.equal(t.posts[0].pauseWindow, "5-hour");
    assert.equal(t.state.pauses.a.resetAt, RESET);
    // Weekly drops under 2% while it waits: it now waits for the weekly reset (later), not the 5-hour one.
    weekly = 0.5;
    t.advance(PAUSE_CHECK_MS);
    await t.show(ended("run_2", "completed", endMs + 30_000));
    assert.equal(t.state.pauses.a.resetAt, WEEKLY_RESET);
    assert.deepEqual(t.state.pauses.a.windows.map((w) => w.id), ["seven_day", "five_hour"], "the deciding window first");
    assert.deepEqual([t.state.pauses.a.pauseWindow, t.state.pauses.a.pauseAt, t.state.pauses.a.percentLeft], ["weekly", 2, 0.5], "a wake sent from now on names the window it waits for");
    assert.ok(t.logs.some((l) => l.event === "pause-rescheduled" && l.resetAt === WEEKLY_RESET));
    // The old 5-hour resume time passes: nothing is sent.
    t.advance(Date.parse(RESET) + RESUME_MARGIN_MS - t.now());
    await t.show(ended("run_2", "completed", endMs + 30_000));
    assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE, "/compact"]);

    // The timer the pause kept (here: weekly went low only after the last look, right before the 5-hour reset).
    const late = setup({ pauseAt: 10, percentLeft: () => session, weeklyLeft: () => weekly });
    weekly = 50;
    session = 5;
    await late.show(running("run_1"));
    const lateEnd = late.now();
    await late.show(ended("run_1", "completed", lateEnd));
    await late.show(running("run_2"));
    await late.show(ended("run_2", "completed", lateEnd + 30_000));
    weekly = 0.5;
    late.advance(Date.parse(RESET) + RESUME_MARGIN_MS - late.now());
    await late.show(ended("run_2", "completed", lateEnd + 30_000));
    assert.deepEqual(texts(late.dispatched), [PAUSE_MESSAGE, "/compact"], "not resumed into a weekly window under its threshold");
    assert.equal(late.state.pauses.a.resumeAt, new Date(Date.parse(WEEKLY_RESET) + RESUME_MARGIN_MS).toISOString());
    // At the weekly reset (the window past it no longer counts) it resumes.
    late.advance(Date.parse(WEEKLY_RESET) + RESUME_MARGIN_MS - late.now());
    await late.show(ended("run_2", "completed", lateEnd + 30_000));
    assert.deepEqual(texts(late.dispatched), [PAUSE_MESSAGE, "/compact", RESUME_MESSAGE]);
  });

  it("takes a reset read a little differently on each look for the same reset, not a new one", async () => {
    let drift = 0;
    const t = setup({ pauseAt: 10, usageForWake: async () => claudeWindows(fiveHour(5, new Date(Date.parse(RESET) + drift).toISOString()), sevenDay(50)) });
    await t.show(running("run_1"));
    const endMs = t.now();
    await t.show(ended("run_1", "completed", endMs));
    await t.show(running("run_2"));
    await t.show(ended("run_2", "completed", endMs + 30_000));
    for (let i = 0; i < 5; i++) {
      drift += 1_000;
      t.advance(PAUSE_CHECK_MS);
      await t.show(ended("run_2", "completed", endMs + 30_000));
    }
    assert.equal(t.logs.some((l) => l.event === "pause-rescheduled"), false);
    assert.equal(t.state.pauses.a.resetAt, RESET);
    // A reset that really moved is taken.
    drift = 3 * 3_600_000;
    t.advance(PAUSE_CHECK_MS);
    await t.show(ended("run_2", "completed", endMs + 30_000));
    assert.equal(t.state.pauses.a.resetAt, new Date(Date.parse(RESET) + drift).toISOString());
  });

  it("a pause with no reset time known takes one once a low window reports it", async () => {
    let resetsAt = null;
    const t = setup({ pauseAt: 10, usageForWake: async () => usageBlock(5, { resetsAt }) });
    await t.show(running("run_1"));
    const endMs = t.now();
    await t.show(ended("run_1", "completed", endMs));
    await t.show(running("run_2"));
    await t.show(ended("run_2", "completed", endMs + 30_000));
    assert.equal(t.posts[0].resumeAt, null);
    resetsAt = RESET;
    t.advance(PAUSE_CHECK_MS);
    await t.show(ended("run_2", "completed", endMs + 30_000));
    assert.equal(t.state.pauses.a.resumeAt, new Date(Date.parse(RESET) + RESUME_MARGIN_MS).toISOString());
  });

  it("never brings a weekly pause's resume forward from a read that leaves the weekly window out", async () => {
    // Paused on the weekly window. Then the provider reads without it, with the 5-hour window low (its reset sooner).
    let read = claudeWindows(fiveHour(60), sevenDay(0.5));
    let mine = {};
    const t = setup({ pauseAt: 10, own: () => mine, usageForWake: async () => read });
    await t.show(running("run_1"));
    const endMs = t.now();
    await t.show(ended("run_1", "completed", endMs));
    await t.show(running("run_2"));
    await t.show(ended("run_2", "completed", endMs + 30_000));
    assert.equal(t.posts[0].pauseWindow, "weekly");
    const weeklyResumeAt = new Date(Date.parse(WEEKLY_RESET) + RESUME_MARGIN_MS).toISOString();
    read = claudeWindows(fiveHour(5));
    t.advance(PAUSE_CHECK_MS);
    await t.show(ended("run_2", "completed", endMs + 30_000));
    assert.equal(t.state.pauses.a.resumeAt, weeklyResumeAt, "still the weekly reset");
    assert.equal(t.logs.some((l) => l.event === "pause-rescheduled"), false);
    // The 5-hour reset passes with the weekly window still unread: nothing is sent.
    t.advance(Date.parse(RESET) + RESUME_MARGIN_MS - t.now());
    await t.show(ended("run_2", "completed", endMs + 30_000));
    assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE, "/compact"]);
    // A full read with the weekly window back above 1% by itself and the 5-hour one low: still the weekly reset (the
    // weekly window would only go under again), not the sooner 5-hour one.
    read = claudeWindows(fiveHour(5, "2026-10-27T18:00:00.000Z"), sevenDay(9));
    t.advance(PAUSE_CHECK_MS);
    await t.show(ended("run_2", "completed", endMs + 30_000));
    assert.equal(t.state.pauses.a.resumeAt, weeklyResumeAt, "an unchanged weekly threshold keeps the weekly reset");
    assert.equal(t.logs.some((l) => l.event === "pause-rescheduled"), false);
    // The weekly threshold turned off on the thread: the 5-hour window, still low, holds it now, until its own reset.
    mine = { pauseAtWeekly: null };
    t.advance(PAUSE_CHECK_MS);
    await t.show(ended("run_2", "completed", endMs + 30_000));
    assert.equal(t.state.pauses.a.resetAt, "2026-10-27T18:00:00.000Z");
    assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE, "/compact"]);
  });

  it("resumes a weekly pause with no reset time once its weekly threshold is turned off, though the window is no longer read", async () => {
    let read = claudeWindows(fiveHour(60), sevenDay(0.5, null));
    let mine = {};
    const t = setup({ pauseAt: 10, own: () => mine, usageForWake: async () => read });
    await t.show(running("run_1"));
    const endMs = t.now();
    await t.show(ended("run_1", "completed", endMs));
    await t.show(running("run_2"));
    await t.show(ended("run_2", "completed", endMs + 30_000));
    assert.deepEqual([t.posts[0].pauseWindow, t.posts[0].resumeAt], ["weekly", null]);
    // The provider stops reporting the weekly window: no evidence, so it waits.
    read = claudeWindows(fiveHour(60));
    t.advance(PAUSE_CHECK_MS);
    await t.show(ended("run_2", "completed", endMs + 30_000));
    assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE, "/compact"]);
    // `pause-at --weekly off`: nothing holds it any more.
    mine = { pauseAtWeekly: null };
    t.advance(PAUSE_CHECK_MS);
    await t.show(ended("run_2", "completed", endMs + 30_000));
    assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE, "/compact", RESUME_OFF_MESSAGE], "says the pause was turned off, not that usage recovered");
    assert.equal(t.state.pauses.a, undefined);
  });

  it("after the threshold that held it is turned off, still waits on a usage read that failed while another threshold is on", async () => {
    let read = claudeWindows(fiveHour(60), sevenDay(0.5));
    let mine = {};
    const t = setup({ pauseAt: 10, own: () => mine, usageForWake: async () => read });
    await t.show(running("run_1"));
    const endMs = t.now();
    await t.show(ended("run_1", "completed", endMs));
    await t.show(running("run_2"));
    await t.show(ended("run_2", "completed", endMs + 30_000));
    mine = { pauseAtWeekly: null };
    read = { at: new Date(START).toISOString(), error: "timeout" };
    t.advance(PAUSE_CHECK_MS);
    await t.show(ended("run_2", "completed", endMs + 30_000));
    assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE, "/compact"], "a failed read is no evidence the 5-hour window is fine");
    read = claudeWindows(fiveHour(4));
    t.advance(PAUSE_CHECK_MS);
    await t.show(ended("run_2", "completed", endMs + 30_000));
    assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE, "/compact"], "nor a 5-hour window under its threshold");
    // The 5-hour window under 10% took the pause over (its reset, sooner): once it is back, usage did recover.
    assert.deepEqual([t.state.pauses.a.pauseWindow, t.state.pauses.a.resetAt], ["session", RESET]);
    read = claudeWindows(fiveHour(40));
    t.advance(PAUSE_CHECK_MS);
    await t.show(ended("run_2", "completed", endMs + 30_000));
    assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE, "/compact", RESUME_EARLY_MESSAGE]);
  });

  it("with no reset time known, takes a window that held the pause as gone once it has been missing from every read for a while", async () => {
    let read = claudeWindows(fiveHour(60), sevenDay(0.5, null));
    const t = setup({ pauseAt: 10, usageForWake: async () => read });
    await t.show(running("run_1"));
    const endMs = t.now();
    await t.show(ended("run_1", "completed", endMs));
    await t.show(running("run_2"));
    await t.show(ended("run_2", "completed", endMs + 30_000));
    assert.equal(t.posts[0].resumeAt, null);
    read = claudeWindows(fiveHour(60));
    t.advance(PAUSE_CHECK_MS);
    await t.show(ended("run_2", "completed", endMs + 30_000));
    assert.ok(t.state.pauses.a.blockersMissingSince, "missing since this read");
    // Back for a read: the clock starts again.
    read = claudeWindows(fiveHour(60), sevenDay(0.5, null));
    t.advance(PAUSE_CHECK_MS);
    await t.show(ended("run_2", "completed", endMs + 30_000));
    assert.equal(t.state.pauses.a.blockersMissingSince, undefined);
    read = claudeWindows(fiveHour(60));
    t.advance(PAUSE_CHECK_MS);
    await t.show(ended("run_2", "completed", endMs + 30_000));
    t.advance(BLOCKER_GONE_MS - PAUSE_CHECK_MS);
    await t.show(ended("run_2", "completed", endMs + 30_000));
    assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE, "/compact"], "not yet");
    t.advance(PAUSE_CHECK_MS);
    await t.show(ended("run_2", "completed", endMs + 30_000));
    assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE, "/compact", RESUME_EARLY_MESSAGE], "not that the limit reset: nothing says it did");
    assert.equal(t.logs.filter((l) => l.event === "pause-blocker-gone").length, 1);
  });

  it("does not end a weekly pause early on a usage read that shows only the 5-hour window", async () => {
    let sessionOnly = false;
    const t = setup({
      pauseAt: 10,
      usageForWake: async () => {
        const block = usageBlock(60, { weeklyLeft: 0.5 });
        if (sessionOnly) block.claude.claudeAgent.windows = block.claude.claudeAgent.windows.filter((w) => w.id === "five_hour");
        return block;
      },
    });
    await t.show(running("run_1"));
    const endMs = t.now();
    await t.show(ended("run_1", "completed", endMs));
    await t.show(running("run_2"));
    await t.show(ended("run_2", "completed", endMs + 30_000));
    assert.equal(t.posts[0].pauseWindow, "weekly");
    sessionOnly = true;
    t.advance(PAUSE_CHECK_MS);
    await t.show(ended("run_2", "completed", endMs + 30_000));
    assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE, "/compact"], "still paused");
  });

  it("picks up a threshold changed on the live thread (pause-at, send --pause-at) on its next look, running or paused", async () => {
    // Running at 3% weekly: above the 2% default. Raised to 5% on the thread: paused on the next look.
    let mine = {};
    const t = setup({ pauseAt: 10, own: () => mine, percentLeft: () => 60, weeklyLeft: () => 3 });
    await t.show(running("run_1"));
    assert.deepEqual(t.dispatched, []);
    mine = { pauseAtWeekly: 5 };
    t.advance(PAUSE_CHECK_MS);
    await t.show(running("run_1"));
    assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE]);
    assert.deepEqual([t.state.pauses.a.pauseWindow, t.state.pauses.a.pauseAt], ["weekly", 5]);
    const endMs = t.now();
    await t.show(ended("run_1", "completed", endMs));
    await t.show(running("run_2"));
    await t.show(ended("run_2", "completed", endMs + 30_000));
    assert.equal(t.posts[0].status, "paused-low-usage");
    // Paused until the weekly reset; the weekly threshold lowered back to 2% on the thread: resumed on the next look.
    t.advance(PAUSE_CHECK_MS);
    await t.show(ended("run_2", "completed", endMs + 30_000));
    assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE, "/compact"], "still under 5%");
    mine = { pauseAtWeekly: 2 };
    t.advance(PAUSE_CHECK_MS);
    await t.show(ended("run_2", "completed", endMs + 30_000));
    assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE, "/compact", RESUME_EARLY_MESSAGE]);
  });

  it("uses its own weekly threshold when the thread has one (--pause-at-weekly)", async () => {
    const t = setup({ pauseAt: 10, pauseAtWeekly: 15, percentLeft: () => 60, weeklyLeft: () => 11 });
    await t.show(running("run_1"));
    assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE]);
    assert.deepEqual([t.state.pauses.a.pauseWindow, t.state.pauses.a.pauseAt], ["weekly", 15]);
  });

  it("a thread already running with a stored single threshold gets the split once the watcher restarts: its value is the 5-hour one", async () => {
    // Launched with --pause-at 10 before the split: its record has only `pauseAt`.
    let session = 60;
    const t = setup({ pauseAt: 10, percentLeft: () => session, weeklyLeft: () => 11 });
    await t.show(running("run_1"));
    assert.deepEqual(t.dispatched, [], "weekly 11% no longer pauses it");
    session = 9;
    t.advance(PAUSE_CHECK_MS);
    await t.show(running("run_1"));
    assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE], "its 10% still applies to the 5-hour window");
    assert.deepEqual([t.state.pauses.a.pauseWindow, t.state.pauses.a.pauseAt], ["session", 10]);
  });

  it("resumes a thread an older version paused on a weekly window now at or above the weekly threshold, without waiting for the weekly reset", async () => {
    // Kept by the version before the split: one threshold (10), a weekly window at 9% under it, resume at the weekly reset.
    const weeklyResumeAt = new Date(Date.parse(WEEKLY_RESET) + RESUME_MARGIN_MS).toISOString();
    const state = {
      createdAt: T0,
      threads: { a: { bot: "CoreBot", key: "paused-low-usage:run_1", status: "paused-low-usage", at: new Date(START).toISOString(), outcome: "sent" } },
      pauses: {
        a: {
          bot: "CoreBot",
          phase: "paused",
          runId: "run_1",
          pauseAt: 10,
          instanceId: "claudeAgent",
          percentLeft: 9,
          resetAt: WEEKLY_RESET,
          windows: [{ id: "seven_day", label: "Weekly", kind: "weekly", percentLeft: 9, resetsAt: WEEKLY_RESET }],
          askedAt: new Date(START - 3_600_000).toISOString(),
          endedRunId: "run_1",
          lastRunId: "run_2",
          wakeKey: "paused-low-usage:run_1",
          woken: true,
          compacted: true,
          resumeAt: weeklyResumeAt,
        },
      },
      pauseAsked: { a: "run_1" },
    };
    const t = setup({ state, pauseAt: 10, percentLeft: () => 60, weeklyLeft: () => 9 });
    await t.show(ended("run_2", "completed", START - 60_000));
    assert.deepEqual(texts(t.dispatched), [RESUME_EARLY_MESSAGE], "9% weekly is above the 2% weekly threshold: resumed now");
    assert.equal(t.state.pauses.a, undefined);
    assert.deepEqual(t.logs.filter((l) => l.event === "pause-resumed").map((l) => l.reason), ["recovered"]);
  });

  it("keeps an older weekly pause waiting while the weekly window is still under the new threshold, and waits for a sooner 5-hour reset when only that one is still low", async () => {
    const weeklyResumeAt = new Date(Date.parse(WEEKLY_RESET) + RESUME_MARGIN_MS).toISOString();
    const legacy = () => ({
      createdAt: T0,
      threads: { a: { bot: "CoreBot", key: "paused-low-usage:run_1", status: "paused-low-usage", at: new Date(START).toISOString(), outcome: "sent" } },
      pauses: {
        a: {
          bot: "CoreBot",
          phase: "paused",
          runId: "run_1",
          pauseAt: 10,
          instanceId: "claudeAgent",
          percentLeft: 0.5,
          resetAt: WEEKLY_RESET,
          windows: [{ id: "seven_day", label: "Weekly", kind: "weekly", percentLeft: 0.5, resetsAt: WEEKLY_RESET }],
          endedRunId: "run_1",
          lastRunId: "run_2",
          wakeKey: "paused-low-usage:run_1",
          woken: true,
          compacted: true,
          resumeAt: weeklyResumeAt,
        },
      },
      pauseAsked: { a: "run_1" },
    });
    // Weekly still under 1%: it waits for the weekly reset, as before.
    const still = setup({ state: legacy(), pauseAt: 10, percentLeft: () => 60, weeklyLeft: () => 0.5 });
    await still.show(ended("run_2", "completed", START - 60_000));
    assert.deepEqual(still.dispatched, []);
    assert.equal(still.state.pauses.a.resumeAt, weeklyResumeAt);
    // Weekly above 1% but the 5-hour window under 10%: it now waits only for the 5-hour reset (its old single 10% was
    // the weekly window's threshold too: lowered since, so the sooner reset is taken).
    const sooner = setup({ state: legacy(), pauseAt: 10, percentLeft: () => 5, weeklyLeft: () => 9 });
    await sooner.show(ended("run_2", "completed", START - 60_000));
    assert.deepEqual(sooner.dispatched, []);
    assert.equal(sooner.state.pauses.a.resumeAt, new Date(Date.parse(RESET) + RESUME_MARGIN_MS).toISOString());
    assert.deepEqual(sooner.state.pauses.a.windows.map((w) => [w.id, w.current]), [["five_hour", undefined], ["seven_day", false]], "the weekly window, above 2% now, is no longer low");
    assert.deepEqual([sooner.state.pauses.a.pauseWindow, sooner.state.pauses.a.percentLeft], ["session", 5]);
    sooner.advance(Date.parse(RESET) + RESUME_MARGIN_MS - sooner.now());
    await sooner.show(ended("run_2", "completed", START - 60_000));
    assert.deepEqual(texts(sooner.dispatched), [RESUME_MESSAGE], "resumed at the 5-hour reset");
  });

  it("under the act policy, folds the pause wake into the resumed run's wake", async () => {
    let left = 12;
    const t = setup({ wakeDefaults: { wakePolicy: "act", settleSeconds: 0 }, percentLeft: () => left });
    await t.show(running("run_1"));
    const endMs = t.now();
    await t.show(ended("run_1", "completed", endMs));
    await t.show(running("run_2"));
    await t.show(ended("run_2", "completed", endMs + 30_000));
    assert.equal(t.posts.length, 0, "no pause wake: the watcher resumes the thread itself");
    assert.equal(t.state.threads.a.outcome, "folded");
    assert.equal(t.state.threads.a.key, "paused-low-usage:run_1");
    assert.equal(t.state.threads.a.covers, "completed:run_2", "it still stands for the compaction's end");
    const resumeAt = new Date(Date.parse(RESET) + RESUME_MARGIN_MS).toISOString();
    t.advance(Date.parse(resumeAt) - t.now());
    await t.show(ended("run_2", "completed", endMs + 30_000));
    assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE, "/compact", RESUME_MESSAGE], "resumed at the reset");
    left = 90;
    await t.show(running("run_3"));
    await t.show(ended("run_3", "completed", t.now() + 60_000));
    assert.deepEqual(t.posts.map((p) => p.status), ["completed"]);
    assert.deepEqual(t.posts[0].foldedEnds, [{ status: "paused-low-usage", runId: "run_1", at: new Date(endMs).toISOString(), resetAt: RESET, resumeAt, compacted: true }]);
  });

  it("under the act policy, sends the folded pause wake after all when the resume never comes", async () => {
    const t = setup({ wakeDefaults: { wakePolicy: "act", settleSeconds: 0 }, failResume: true });
    await t.show(running("run_1"));
    const endMs = t.now();
    await t.show(ended("run_1", "completed", endMs));
    await t.show(running("run_2"));
    await t.show(ended("run_2", "completed", endMs + 30_000));
    assert.equal(t.posts.length, 0);
    const wakeBy = Date.parse(RESET) + RESUME_MARGIN_MS + NOTICE_GRACE_MS;
    t.advance(wakeBy - 5 * 60_000 - t.now());
    // The resume fails on every try.
    for (let i = 0; i < 4; i++) {
      t.advance(60_000);
      await t.show(ended("run_2", "completed", endMs + 30_000));
    }
    assert.equal(t.posts.length, 0, "not before the grace has passed");
    for (let i = 0; i < 3; i++) {
      t.advance(60_000);
      await t.show(ended("run_2", "completed", endMs + 30_000));
    }
    assert.deepEqual(t.posts.map((p) => [p.status, p.resumeMissed]), [["paused-low-usage", true]]);
    assert.equal(t.posts[0].result.runId, "run_1", "the paused turn's result");
  });

  it("under the act policy, drops an overdue pause wake when the thread resumed while its usage was read", async () => {
    const usageGate = {};
    const t = setup({ wakeDefaults: { wakePolicy: "act", settleSeconds: 0 }, failResume: true, usageGate });
    await t.show(running("run_1"));
    const endMs = t.now();
    await t.show(ended("run_1", "completed", endMs));
    await t.show(running("run_2"));
    await t.show(ended("run_2", "completed", endMs + 30_000));
    t.advance(Date.parse(RESET) + RESUME_MARGIN_MS + NOTICE_GRACE_MS + 60_000 - t.now());
    let open;
    usageGate.promise = new Promise((r) => (open = r));
    // Overdue: its delivery waits on the usage read.
    await t.glance(ended("run_2", "completed", endMs + 30_000));
    // Meanwhile the thread goes on (a follow-up started a turn).
    await t.glance(running("run_3"));
    open();
    usageGate.promise = null;
    await t.flush();
    assert.deepEqual(t.posts, [], "no resumeMissed wake for a running thread");
  });

  it("does not ask again for the same run after a pause was dropped", async () => {
    const t = setup();
    await t.show(running("run_1"));
    // A failed end drops the pause (its own wake goes out).
    await t.show(ended("run_1", "failed"));
    assert.equal(t.state.pauses.a, undefined);
    assert.equal(t.posts[0].status, "failed");
    t.advance(PAUSE_CHECK_MS * 2);
    await t.show(running("run_1"));
    assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE], "one message per pause");
  });

  it("leaves a thread alone while usage is above the threshold, and when it has no threshold", async () => {
    const t = setup({ percentLeft: () => 50 });
    await t.show(running("run_1"));
    assert.equal(t.dispatched.length, 0);
    const off = setup({ pauseAt: null });
    await off.show(running("run_1"));
    assert.equal(off.dispatched.length, 0);
  });

  it("uses the bot's default threshold for a thread launched without one", async () => {
    const t = setup({ threshold: 15, percentLeft: () => 10 });
    await t.show(running("run_1"));
    assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE]);
    assert.equal(t.state.pauses.a.pauseAt, 15);
  });

  it("never asks while a question or approval is waiting (a message would answer it)", async () => {
    const t = setup();
    await t.show(running("run_1", { status: "waiting", pendingRuntimeRequest: { id: "req_1", kind: "command", createdAt: new Date(START).toISOString() } }));
    assert.equal(t.dispatched.length, 0);
    assert.equal(t.posts[0].status, "approval-pending", "the approval still wakes the bot");
  });

  it("does nothing when the user has the thread", async () => {
    const t = setup({ takeovers: { a: { bot: "CoreBot", state: "taken-over" } } });
    await t.show(running("run_1"));
    assert.equal(t.dispatched.length, 0);
  });

  it("a snooze ends a pause under way: nothing more is sent into the thread, before or after unsnooze", async () => {
    const snoozed = { snoozedUntil: SNOOZE_INDEFINITE_UNTIL };
    const t = setup();
    await t.show(running("run_1"));
    assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE]);
    await t.show({ ...running("run_1"), ...snoozed });
    assert.equal(t.state.pauses.a, undefined);
    assert.ok(t.logs.some((l) => l.event === "pause-dropped" && l.reason === "snoozed"));
    const endMs = t.now();
    await t.show({ ...ended("run_1", "completed", endMs), ...snoozed });
    assert.equal(t.posts.length, 0, "its end is held as seen");
    // Unsnoozed: the pause is over; nothing is compacted or resumed, and the end held meanwhile isn't replayed.
    t.advance(24 * 60 * 60_000);
    await t.show(ended("run_1", "completed", endMs));
    assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE]);
    assert.equal(t.posts.length, 0);
  });

  it("sends no pause message into a thread snoozed before the watcher's snapshot shows it", async () => {
    // T3 has it snoozed (the thread read right before sending says so); the shell the watcher has doesn't show it yet.
    const t = setup({ messages: { fetchProjection: async () => ({ ...projectionFor(running("run_1")), thread: { id: "a", snoozedUntil: SNOOZE_INDEFINITE_UNTIL } }) } });
    await t.show(running("run_1"));
    assert.deepEqual(t.dispatched, []);
  });

  it("drops the pause when the user takes over after it was asked: no compaction, no wake, no resume", async () => {
    const takeovers = {};
    const t = setup({ takeovers });
    await t.show(running("run_1"));
    takeovers.a = { bot: "CoreBot", state: "taken-over" };
    await t.show(running("run_1"));
    assert.equal(t.state.pauses.a, undefined);
    assert.ok(t.logs.some((l) => l.event === "pause-dropped" && l.reason === "takeover"));
    await t.show(ended("run_1"));
    t.advance(24 * 60 * 60_000);
    await t.show(ended("run_1"));
    assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE]);
    assert.equal(t.posts.length, 0);
  });

  it("cancels the resume when the thread is followed up while paused", async () => {
    const t = setup();
    await t.show(running("run_1"));
    await t.show(ended("run_1"));
    await t.show(ended("run_2", "completed", START + 10_000));
    assert.equal(t.posts[0].status, "paused-low-usage");
    await t.show(running("run_3"));
    assert.equal(t.state.pauses.a, undefined);
    t.advance(Date.parse(RESET) + RESUME_MARGIN_MS - t.now() + 1000);
    await t.show(ended("run_3", "completed", t.now()));
    assert.ok(!texts(t.dispatched).includes(RESUME_MESSAGE));
    assert.equal(t.posts.at(-1).status, "completed", "the follow-up's end wakes the bot as usual");
  });

  it("turns into a limit wake when the turn hits the usage limit before it wraps up", async () => {
    const t = setup();
    await t.show(running("run_1"));
    await t.show(ended("run_1", "failed", START, { lastErrorClass: "usage_limit", usageLimitResetAt: RESET, lastError: "You've hit your session limit" }));
    assert.equal(t.state.pauses.a, undefined);
    assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE], "no compaction");
    assert.equal(t.posts[0].status, "limit");
    assert.equal(t.posts[0].resetAt, RESET);
  });

  it("re-sends an unread pause wake like any other", async () => {
    const t = setup();
    await t.show(running("run_1"));
    await t.show(ended("run_1"));
    await t.show(ended("run_2", "completed", START + 10_000));
    t.advance(31 * 60_000);
    await t.show(ended("run_2", "completed", START + 10_000));
    assert.deepEqual(t.posts.map((p) => [p.status, p.resend]), [["paused-low-usage", undefined], ["paused-low-usage", 1]]);
  });

  it("wakes anyway when the compaction doesn't end in time, or can't be sent", async () => {
    const t = setup();
    await t.show(running("run_1"));
    await t.show(ended("run_1"));
    t.advance(COMPACT_WAIT_MS);
    await t.show(ended("run_1"));
    assert.equal(t.posts[0].status, "paused-low-usage");
    assert.equal(t.posts[0].compacted, "unknown");
  });

  it("wakes with compacted: false when the provider can't compact", async () => {
    const t = setup({ failCompact: true });
    await t.show(running("run_1"));
    await t.show(ended("run_1"));
    assert.equal(t.posts[0].status, "paused-low-usage");
    assert.equal(t.posts[0].compacted, false);
    assert.equal(t.state.pauses.a.phase, "paused");
  });

  // 2026-11-18: a Claude thread (T3: its steering cuts off the running tool) launched with a threshold of 90 had the
  // ask queued behind its turn a minute in. The turn finished its final report hours later; T3 then started the queued
  // ask as a turn of its own, the pause compacted the thread, and the turn's completed wake was folded into the pause
  // wake, itself folded until the resume two days later: the bot never heard the thread had finished.
  it("replay 2026-11-18: a thread that finishes on its own while usage is low gets its completed wake, never an ask, compaction or pause", async () => {
    let left = 53;
    const t = setup({ steer: false, pauseAt: 90, percentLeft: () => left, wakeDefaults: { wakePolicy: "act" } });
    await t.show(running("run_1"));
    assert.deepEqual(
      t.logs.filter((l) => l.event === "pause-not-asked").map((l) => [l.runId, l.percentLeft, l.reason]),
      [["run_1", 53, "cannot-steer"]],
      "below the threshold it was given, but this turn can't take the ask",
    );
    assert.deepEqual(t.dispatched, [], "no ask queued behind the running turn");
    assert.equal(t.state.pauses.a, undefined, "no pause kept");
    // Hours of work, usage going down (39% left on the 5-hour window by the end).
    left = 39;
    for (let i = 0; i < 4; i++) {
      t.advance(60 * 60_000);
      await t.show(running("run_1"));
    }
    assert.deepEqual(t.dispatched, [], "not asked again for the same run");
    // The final report: the run ends on its own.
    const endMs = t.now();
    await t.show(ended("run_1", "completed", endMs));
    t.advance(60_000);
    await t.show(ended("run_1", "completed", endMs));
    assert.deepEqual(t.posts.map((p) => [p.status, p.result?.runId]), [["completed", "run_1"]], "its own completed wake");
    assert.deepEqual(t.dispatched, [], "no finish-and-stop message and no /compact into the finished thread");
    assert.ok(!t.logs.some((l) => l.event === "wake-folded" || l.event === "pause-compacting" || l.event === "pause-ready"));
    assert.equal(t.state.threads.a.key, "completed:run_1");
  });

  it("replay 2026-11-18: a pause an older watcher queued behind the turn never takes the turn's end over, nor compacts", async () => {
    // As the previous watcher left it in notify-state.json: asked by queueing the message behind run_1.
    const state = {
      createdAt: T0,
      threads: {},
      pauses: {
        a: { bot: "CoreBot", phase: "asked", runId: "run_1", pauseAt: 90, percentLeft: 53, resetAt: RESET, askedAt: new Date(START).toISOString(), commandId: "cmd-ask", messageId: "msg-ask", attempts: 1, asked: "queue" },
      },
      pauseAsked: { a: "run_1" },
    };
    const t = setup({ steer: false, pauseAt: 90, percentLeft: () => 39, state });
    await t.show(running("run_1"));
    assert.equal(t.state.pauses.a?.phase, "asked", "still waiting on the turn");
    // run_1 finishes (its final report), then T3 starts the queued ask as run_2.
    const endMs = t.now();
    await t.show(ended("run_1", "completed", endMs));
    assert.equal(t.state.pauses.a, undefined, "the run ended on its own: the pause is over");
    assert.deepEqual(t.logs.filter((l) => l.event === "pause-dropped").map((l) => l.reason), ["ended-on-its-own"]);
    assert.deepEqual(t.posts.map((p) => [p.status, p.result?.runId]), [["completed", "run_1"]], "run_1's completed wake goes out");
    await t.show(running("run_2"));
    await t.show(ended("run_2", "completed", endMs + 20_000));
    assert.deepEqual(t.dispatched, [], "no /compact");
    assert.ok(!t.posts.some((p) => p.status === "paused-low-usage"));
    assert.ok(!t.logs.some((l) => l.event === "wake-folded" || l.event === "pause-compacting"));
  });

  it("replay 2026-11-18, the same end found behind the queued ask's turn: it goes out as usual, never stood for by the pause", async () => {
    const state = {
      createdAt: T0,
      threads: {},
      pauses: {
        a: { bot: "CoreBot", phase: "asked", runId: "run_1", pauseAt: 90, percentLeft: 53, resetAt: RESET, askedAt: new Date(START).toISOString(), commandId: "cmd-ask", messageId: "msg-ask", attempts: 1, asked: "queue" },
      },
      pauseAsked: { a: "run_1" },
    };
    const t = setup({ steer: false, pauseAt: 90, percentLeft: () => 39, state });
    await t.show(running("run_1"));
    // T3 shows the queued ask as the latest run while run_1 still runs, then run_1 ends unseen.
    await t.show({ ...running("run_2"), status: "queued", activeRunId: "run_1" });
    assert.equal(t.state.pauses.a?.phase, "asked", "the asked run still runs ahead of the queued one");
    t.pastRuns.push({ id: "run_1", status: "completed", completedAt: new Date(START + 5_000).toISOString() });
    // run_2 is the ask itself (the queued message's own turn).
    t.pastRuns.push({ id: "run_2", status: "running", userMessageId: "msg-ask" });
    await t.show(running("run_2"));
    assert.equal(t.state.pauses.a, undefined);
    assert.deepEqual(t.logs.filter((l) => l.event === "pause-dropped").map((l) => l.reason), ["moved-on"]);
    // Never asked in its turn, however long it runs.
    for (let i = 0; i < 2; i++) {
      t.advance(PAUSE_CHECK_MS * 2);
      await t.show(running("run_2"));
    }
    assert.ok(!t.logs.some((l) => l.event === "pause-not-asked" || l.event === "pause-low-usage"), "never asked");
    await t.show(ended("run_2", "completed", START + 20_000));
    assert.deepEqual(t.posts.map((p) => [p.status, p.runId ?? p.result?.runId]), [["completed", "run_1"], ["completed", "run_2"]], "run_1's end wakes the bot");
    assert.ok(!t.logs.some((l) => l.event === "wake-folded" || l.event === "pause-compacting"));
    assert.deepEqual(t.dispatched, []);
  });

  it("an ask that reaches the thread just after its run ended (T3 starts it as a turn of its own) never compacts, and the run's end still wakes the bot", async () => {
    const t = setup();
    await t.show(running("run_1"));
    const [askCommand] = t.dispatched;
    assert.deepEqual(askCommand.dispatchMode, { type: "steer_active", targetRunId: "run_1" });
    // run_1 had just finished its own final turn: T3 started the steered ask as run_2.
    const endMs = t.now();
    t.pastRuns.push({ id: "run_1", status: "completed", completedAt: new Date(endMs).toISOString() });
    t.pastRuns.push({ id: "run_2", status: "running", userMessageId: askCommand.messageId });
    await t.show(ended("run_1", "completed", endMs));
    assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE], "no /compact");
    assert.equal(t.state.pauses.a, undefined);
    assert.deepEqual(t.logs.filter((l) => l.event === "pause-dropped").map((l) => l.reason), ["ask-own-turn"]);
    assert.deepEqual(t.posts.map((p) => [p.status, p.result?.runId]), [["completed", "run_1"]], "run_1's completed wake, handed back");
    // run_2 is the ask itself: however long it runs with usage low, it is never asked a second time.
    for (let i = 0; i < 3; i++) {
      t.advance(PAUSE_CHECK_MS * 2);
      await t.show(running("run_2"));
    }
    await t.show(ended("run_2", "completed", t.now()));
    assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE], "one wrap-up message, no /compact");
    assert.ok(!t.posts.some((p) => p.status === "paused-low-usage"));
  });

  it("hands the end back when the thread can't be read before the compaction and the snapshot shows it went on", async () => {
    const t = setup();
    await t.show(running("run_1"));
    const endMs = t.now();
    t.pastRuns.push({ id: "run_1", status: "completed", completedAt: new Date(endMs).toISOString() });
    let fail;
    const gate = { promise: new Promise((_, reject) => (fail = reject)) };
    gate.promise.catch(() => {});
    t.setGate(gate);
    await t.glance(ended("run_1", "completed", endMs));
    assert.equal(t.state.pauses.a?.phase, "compacting");
    // A follow-up starts while the read before the compaction fails.
    await t.glance(running("run_2"));
    t.setGate(null);
    fail(new Error("socket closed"));
    await t.flush();
    await t.show(running("run_2"));
    assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE], "no /compact into the follow-up");
    assert.deepEqual(t.logs.filter((l) => l.event === "pause-dropped").map((l) => l.reason), ["moved-on"]);
    assert.deepEqual(t.posts.map((p) => [p.status, p.runId ?? p.result?.runId]), [["completed", "run_1"]], "run_1's end goes out");
    // The follow-up is a task of its own, with usage still low: asked in its own right.
    t.advance(PAUSE_CHECK_MS * 2);
    await t.show(running("run_2"));
    assert.deepEqual(t.dispatched.map((c) => c.dispatchMode), [
      { type: "steer_active", targetRunId: "run_1" },
      { type: "steer_active", targetRunId: "run_2" },
    ]);
  });

  it("a retry finds a follow-up queued behind the run: the pause ends, nothing goes into the run, and the follow-up is asked once it runs", async () => {
    const t = setup({ failAsks: 1 });
    await t.show(running("run_1"));
    assert.equal(t.dispatched.length, 0, "the first attempt failed");
    t.advance(60_000);
    await t.show({ ...running("run_2"), status: "queued", activeRunId: "run_1" });
    assert.deepEqual(t.dispatched, [], "not into run_1 with run_2 queued behind it");
    assert.deepEqual(t.logs.filter((l) => l.event === "pause-dropped").map((l) => l.reason), ["follow-up-queued"]);
    t.advance(PAUSE_CHECK_MS * 2);
    await t.show(running("run_2"));
    assert.deepEqual(t.dispatched.map((c) => c.dispatchMode), [{ type: "steer_active", targetRunId: "run_2" }]);
  });

  it("turned off before its ask went out (pause-at --no-pause), the pause ends: nothing is asked, compacted or resumed", async () => {
    let mine = {};
    const t = setup({ failAsks: 1, own: () => mine });
    await t.show(running("run_1"));
    assert.equal(t.dispatched.length, 0, "the first attempt failed");
    mine = { pauseAt: null, pauseAtWeekly: null };
    t.advance(60_000);
    await t.show(running("run_1"));
    assert.deepEqual(t.dispatched, [], "the retry isn't sent");
    assert.deepEqual(t.logs.filter((l) => l.event === "pause-dropped").map((l) => l.reason), ["off"]);
    assert.equal(t.state.pauses.a, undefined);
    t.advance(PAUSE_CHECK_MS * 2);
    await t.show(running("run_1"));
    assert.deepEqual(t.dispatched, [], "nor asked again: both thresholds are off");
  });

  it("never steers the ask into a later run: a retry after the asked run ended ends the pause instead", async () => {
    const t = setup({ failAsks: 1 });
    await t.show(running("run_1"));
    assert.equal(t.dispatched.length, 0, "the first attempt failed");
    // The failed attempt's id is in the sent log (recorded before each send).
    const [run1Ask] = t.recorded;
    // run_1 ends and the bot's follow-up run_2 starts before the retry.
    t.pastRuns.push({ id: "run_1", status: "failed", completedAt: new Date(t.now()).toISOString() });
    t.advance(60_000);
    await t.show(running("run_2"));
    assert.ok(t.logs.some((l) => l.event === "pause-dropped" && l.reason === "moved-on"), "run_1's pause ends");
    assert.ok(!t.dispatched.some((c) => c.messageId === run1Ask), "run_1's ask never goes into run_2");
    // run_2 is a run of its own with usage low: asked in its own right, with its own pause.
    assert.deepEqual(t.dispatched.map((c) => c.dispatchMode), [{ type: "steer_active", targetRunId: "run_2" }]);
    assert.ok(t.logs.some((l) => l.event === "pause-asked" && l.runId === "run_2"));
  });

  it("asks nothing while a follow-up is queued behind the running turn, then asks the follow-up once it runs", async () => {
    const t = setup();
    // T3 shows the queued follow-up run_2 as the latest run while run_1 still runs.
    await t.show({ ...running("run_2"), status: "queued", activeRunId: "run_1" });
    t.advance(PAUSE_CHECK_MS * 2);
    await t.show({ ...running("run_2"), status: "queued", activeRunId: "run_1" });
    assert.deepEqual(t.dispatched, [], "not into run_1, with run_2 to run unasked after it");
    t.advance(PAUSE_CHECK_MS * 2);
    await t.show(running("run_2"));
    assert.deepEqual(t.dispatched.map((c) => c.dispatchMode), [{ type: "steer_active", targetRunId: "run_2" }]);
  });

  it("a compaction sent before a restart is not taken for the thread going on when it is sent again", async () => {
    const t = setup();
    await t.show(running("run_1"));
    const endMs = t.now();
    t.pastRuns.push({ id: "run_1", status: "completed", completedAt: new Date(endMs).toISOString() });
    // The compaction's send is held up; meanwhile the shell shows its run (as after a restart that re-sends it).
    let open;
    t.setGate({ promise: new Promise((r) => (open = r)) });
    await t.glance(ended("run_1", "completed", endMs));
    const { compactMessageId } = t.state.pauses.a;
    t.pastRuns.push({ id: "run_2", status: "running", userMessageId: compactMessageId });
    await t.glance(running("run_2"));
    t.setGate(null);
    open();
    await t.flush();
    assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE, "/compact"], "the thread read fine: its only later run is the compaction's");
    assert.ok(!t.logs.some((l) => l.event === "pause-dropped"));
  });

  it("takes back the sent-log entry of an ask the backend found the turn over for, and ends the pause", async () => {
    const forgotten = [];
    const t = setup({
      messages: {
        messageIds: () => ({ commandId: "c", messageId: "m" }),
        deliveryFor: async () => ({ mode: "steer", delivery: { into: "turn" } }),
        sendMessage: async () => ({ messageId: "m", turnEnded: true }),
        forgetSent: (bot, threadId, messageId) => forgotten.push([bot, threadId, messageId]),
      },
    });
    await t.show(running("run_1"));
    assert.deepEqual(t.recorded, ["m"], "recorded before the send, as always");
    assert.deepEqual(forgotten, [["CoreBot", "a", "m"]], "and taken back");
    assert.equal(t.state.pauses.a, undefined);
    assert.deepEqual(t.logs.filter((l) => l.event === "pause-dropped").map((l) => l.reason), ["turn-ended"]);
  });

  it("stands only for the paused run's end and the compaction's run behind it, never a follow-up's", () => {
    const pause = { bot: "CoreBot", phase: "asked", runId: "run:x:ordinal:4", messageId: "m" };
    const state = { threads: {}, pauses: { a: pause } };
    const ctl = createPauseController({ state, persist: () => {}, log: () => {}, nowMs: () => START, isoNow: () => T0, liveById: new Map() });
    const covers = (n) => ctl.coversHiddenEnd("a", `run:x:ordinal:${n}`, "completed");
    assert.equal(covers(4), false, "still asked: the pause has taken no end over");
    Object.assign(pause, { phase: "compacting", endedRunId: "run:x:ordinal:4" });
    assert.deepEqual([3, 4, 5].map(covers), [false, true, false], "before the compaction is asked for, nothing after the paused run is its");
    pause.compactRequestedAt = T0;
    assert.deepEqual([4, 5, 6].map(covers), [true, true, false], "the compaction's run, not a follow-up after it");
    pause.compactError = "This provider does not support context compaction.";
    assert.deepEqual([4, 5].map(covers), [true, false], "a refused compaction started no run: the next one is a follow-up");
    assert.equal(ctl.coversHiddenEnd("a", "run:x:ordinal:5", "failed"), false);
  });

  it("an end held for the compaction and handed back once the thread is past it is looked up, not lost", async () => {
    const t = setup({ wakeDefaults: { wakePolicy: "all" } });
    await t.show(running("run_1"));
    const [askCommand] = t.dispatched;
    const endMs = t.now();
    t.pastRuns.push({ id: "run_1", status: "completed", completedAt: new Date(endMs).toISOString() });
    t.pastRuns.push({ id: "run_2", status: "running", userMessageId: askCommand.messageId });
    // The compaction's check is held up while the shell moves on to run_2.
    let open;
    const gate = { promise: new Promise((r) => (open = r)) };
    t.setGate(gate);
    await t.glance(ended("run_1", "completed", endMs));
    assert.equal(t.state.pauses.a?.phase, "compacting");
    assert.equal(t.posts.length, 0, "held for the pause");
    await t.glance(running("run_2"));
    t.setGate(null);
    open();
    await t.flush();
    await t.show(running("run_2"));
    assert.equal(t.state.pauses.a, undefined);
    assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE], "no /compact");
    assert.deepEqual(t.posts.map((p) => [p.status, p.runId ?? p.result?.runId]), [["completed", "run_1"]], "looked up behind run_2 and sent");
  });

  it("never steers into a provider whose steering cuts off a running tool, and never restarts a turn", () => {
    const live = running("run_1");
    const caps = (turns) => ({ ...projectionFor(live), providerSessions: [{ id: "ps", capabilities: { turns } }] });
    assert.deepEqual(pauseDelivery(caps({ supportsActiveSteering: true, supportsQueuedMessages: true })), {
      mode: "steer",
      delivery: { type: "steer_active", targetRunId: "run_1" },
    });
    // Claude as T3 reports it: steering interrupts the running tool, and a queued message would only start once the
    // turn has ended, on a thread that already finished: it can't be asked.
    assert.deepEqual(pauseDelivery(caps({ supportsActiveSteering: true, activeSteeringInterruptsTools: true, supportsQueuedMessages: true })), { mode: "none" });
    assert.deepEqual(pauseDelivery(caps({ supportsQueuedMessages: true })), { mode: "none" });
    assert.deepEqual(pauseDelivery(caps({ supportsSteeringByInterruptRestart: true })), { mode: "none" });
    assert.deepEqual(pauseDelivery({ runs: [] }), { mode: "idle" });
    // No provider session for the run in the projection yet: looked at again. A session that says nothing of its
    // turns can't be asked.
    const noSession = (status) => ({ runs: [{ id: "run_1", status, providerThreadId: "pt" }], providerThreads: [], providerSessions: [] });
    assert.deepEqual(pauseDelivery(noSession("starting")), { mode: "held" });
    assert.deepEqual(pauseDelivery(noSession("running")), { mode: "held" });
    assert.deepEqual(pauseDelivery({ ...projectionFor(live), providerSessions: [{ id: "ps", capabilities: {} }] }), { mode: "none" });
    // A pending question or approval: nothing goes in (a message would answer it), even to an idle thread.
    const asking = { ...caps({ supportsActiveSteering: true }), runtimeRequests: [{ id: "q1", status: "pending" }] };
    assert.deepEqual(pauseDelivery(asking), { mode: "held" });
    assert.deepEqual(pauseDelivery({ runs: [], runtimeRequests: [{ id: "q1", status: "pending" }] }), { mode: "held" });
    // The command each delivery becomes; none given: the message starts a turn at once (the compaction, the resume).
    const ids = pauseMessageIds();
    assert.deepEqual(pauseMessageCommand("a", { text: "hi", ...ids }), {
      type: "message.dispatch", commandId: ids.commandId, createdBy: "user", creationSource: "mcp",
      threadId: "a", messageId: ids.messageId, text: "hi", attachments: [], dispatchMode: { type: "start_immediately" },
    });
    assert.deepEqual(pauseMessageCommand("a", { text: "hi", ...ids, delivery: { type: "queue_after_active" } }).dispatchMode, { type: "queue_after_active" });
  });

  it("never retries the ask into a question or approval that came up after a failed attempt", async () => {
    const t = setup({ failAsks: 1 });
    await t.show(running("run_1"));
    assert.equal(t.dispatched.length, 0);
    const waiting = running("run_1", { status: "waiting", pendingRuntimeRequest: { id: "req_1", kind: "command", createdAt: new Date(START).toISOString() } });
    t.advance(60_000);
    await t.show(waiting);
    t.advance(60_000);
    await t.show(waiting);
    assert.equal(t.dispatched.length, 0, "nothing sent while the approval waits");
    t.advance(60_000);
    await t.show(running("run_1"));
    assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE], "asked once it was resolved");
  });

  it("sends nothing when the user takes over while the ask is on its way", async () => {
    let release;
    const gate = { promise: new Promise((r) => (release = r)) };
    const takeovers = {};
    const t = setup({ gate, takeovers });
    await t.show(running("run_1"));
    takeovers.a = { bot: "CoreBot", state: "paused" };
    release();
    await t.flush();
    assert.equal(t.dispatched.length, 0);
  });

  it("lets a compaction that hits the usage limit wake as `limit`", async () => {
    const t = setup();
    await t.show(running("run_1"));
    await t.show(ended("run_1"));
    await t.show(running("run_2"));
    await t.show(ended("run_2", "failed", START + 5_000, { lastErrorClass: "usage_limit", usageLimitResetAt: RESET }));
    assert.deepEqual(t.posts.map((p) => p.status), ["limit"]);
    assert.equal(t.state.pauses.a, undefined);
  });

  it("lets a question that comes up while compacting wake the bot at once, and never stands for it", async () => {
    const t = setup();
    await t.show(running("run_1"));
    await t.show(ended("run_1"));
    const asking = running("run_2", { status: "waiting", pendingRuntimeRequest: { id: "q_1", kind: "user_input", createdAt: new Date(t.now()).toISOString() } });
    await t.show(asking);
    assert.deepEqual(t.posts.map((p) => p.status), ["question-pending"], "not held until the compaction cap");
    t.advance(COMPACT_WAIT_MS);
    await t.show(asking);
    assert.deepEqual(t.posts.map((p) => p.status), ["question-pending"], "the pause wake waits for the answer");
    await t.show(running("run_2"));
    assert.deepEqual(t.posts.map((p) => p.status), ["question-pending", "paused-low-usage"]);
    await t.show(ended("run_2", "completed", t.now()));
    assert.equal(t.posts.length, 2, "the compaction's end is covered");
  });

  it("sends the pause wake once when the compaction fails, then the failure as usual", async () => {
    const t = setup();
    await t.show(running("run_1"));
    await t.show(ended("run_1"));
    await t.show(running("run_2"));
    await t.show(ended("run_2", "failed", START + 5_000, { lastError: "compaction failed" }));
    for (let i = 0; i < 4; i++) {
      t.advance(60_000);
      await t.show(ended("run_2", "failed", START + 5_000, { lastError: "compaction failed" }));
    }
    assert.deepEqual(t.posts.map((p) => p.status), ["paused-low-usage", "failed"]);
    assert.equal(t.posts[0].compacted, false);
    t.advance(Date.parse(RESET) + RESUME_MARGIN_MS - t.now());
    await t.show(ended("run_2", "failed", START + 5_000, { lastError: "compaction failed" }));
    assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE, "/compact", RESUME_MESSAGE], "still resumed at the reset");
  });

  it("holds the ask while a new user message is still being classified", async () => {
    let release;
    const gate = { promise: new Promise((r) => (release = r)) };
    const t = setup({ gate });
    await t.show(running("run_1"));
    // A user message arrives while the ask awaits the projection; it isn't classified yet.
    await t.show(running("run_1", { latestUserMessageAt: new Date(t.now() + 1000).toISOString() }));
    release();
    await t.flush();
    assert.equal(t.dispatched.length, 0, "nothing sent before the message is classified");
  });

  it("never resumes a thread that moved on while the usage was read", async () => {
    const usageGate = {};
    const t = setup({ usageGate, percentLeft: () => (usageGate.promise ? 90 : 12) });
    await t.show(running("run_1"));
    await t.show(ended("run_1"));
    // No reset time known: it resumes once the usage reads above the threshold.
    t.state.pauses.a.resetAt = null;
    await t.show(ended("run_2", "completed", START + 10_000));
    assert.equal(t.state.pauses.a.resumeAt, null);
    let release;
    usageGate.promise = new Promise((r) => (release = r));
    t.advance(PAUSE_CHECK_MS);
    await t.glance(ended("run_2", "completed", START + 10_000));
    // The bot's follow-up starts and ends while that read is out.
    await t.glance(running("run_3"));
    await t.glance(ended("run_3", "completed", t.now()));
    release();
    await t.flush();
    assert.ok(!texts(t.dispatched).includes(RESUME_MESSAGE));
  });


  it("waits for a compaction that outlasts the cap, without asking again, then resumes", async () => {
    const t = setup();
    await t.show(running("run_1"));
    await t.show(ended("run_1"));
    await t.show(running("run_2"));
    t.advance(COMPACT_WAIT_MS);
    await t.show(running("run_2"));
    assert.equal(t.posts[0].status, "paused-low-usage");
    assert.equal(t.posts[0].compacted, "unknown");
    for (let i = 0; i < 4; i++) {
      t.advance(PAUSE_CHECK_MS * 2);
      await t.show(running("run_2"));
    }
    assert.ok(t.state.pauses.a, "the pause is kept while the compaction runs");
    assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE, "/compact"], "no second wrap-up message");
    await t.show(ended("run_2", "completed", t.now()));
    assert.equal(t.posts.length, 1, "the compaction's end is covered by the pause wake");
    t.advance(Date.parse(RESET) + RESUME_MARGIN_MS - t.now());
    await t.show(ended("run_2", "completed", t.now()));
    assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE, "/compact", RESUME_MESSAGE]);
  });

  it("keeps the compaction's ids before it goes out, so a restart re-sends the same command", async () => {
    const t = setup({ hangCompact: true });
    await t.show(running("run_1"));
    await t.glance(ended("run_1"));
    assert.equal(t.dispatched[1].text, "/compact");
    assert.equal(t.state.pauses.a.compactCommandId, t.dispatched[1].commandId);
    assert.equal(t.state.pauses.a.compactMessageId, t.dispatched[1].messageId);
  });

  it("keeps waiting for a long compaction that stops on a question", async () => {
    const t = setup();
    await t.show(running("run_1"));
    await t.show(ended("run_1"));
    await t.show(running("run_2"));
    t.advance(COMPACT_WAIT_MS);
    await t.show(running("run_2"));
    assert.equal(t.posts[0].status, "paused-low-usage");
    await t.show(running("run_2", { status: "waiting", pendingRuntimeRequest: { id: "q_1", kind: "user_input", createdAt: new Date(t.now()).toISOString() } }));
    assert.ok(t.state.pauses.a, "the pause is kept");
    assert.equal(t.posts.at(-1).status, "question-pending");
    await t.show(ended("run_2", "completed", t.now()));
    t.advance(Date.parse(RESET) + RESUME_MARGIN_MS - t.now());
    await t.show(ended("run_2", "completed", t.now()));
    assert.equal(texts(t.dispatched).at(-1), RESUME_MESSAGE);
    // The compaction's own end wakes nobody, even after the question in it woke the bot.
    assert.deepEqual(t.posts.map((p) => p.status), ["paused-low-usage", "question-pending"]);
  });

  it("a long compaction's end wakes nobody even when the question in it is recorded after that end", async () => {
    const usageGate = {};
    const t = setup({ usageGate });
    await t.show(running("run_1"));
    await t.show(ended("run_1"));
    await t.show(running("run_2"));
    t.advance(COMPACT_WAIT_MS);
    await t.show(running("run_2"));
    assert.equal(t.posts[0].status, "paused-low-usage");
    // The question's wake waits on its usage read while the compaction is answered and ends.
    let release;
    usageGate.promise = new Promise((r) => (release = r));
    await t.glance(running("run_2", { status: "waiting", pendingRuntimeRequest: { id: "q_1", kind: "user_input", createdAt: new Date(t.now()).toISOString() } }));
    await t.glance(ended("run_2", "completed", t.now()));
    usageGate.promise = null;
    release();
    await t.flush();
    await t.show(ended("run_2", "completed", t.now()));
    await t.show(ended("run_2", "completed", t.now()));
    // The question was answered before its wake could go out: dropped (recorded, not sent), and still standing for the
    // compaction's end.
    assert.deepEqual(t.posts.map((p) => p.status), ["paused-low-usage"]);
    assert.ok(t.state.pauses.a, "the pause is kept for its resume");
  });

  it("a long compaction's end wakes nobody even when the question in it is recorded after the resume (review round 4)", async () => {
    const usageGate = {};
    const t = setup({ usageGate });
    await t.show(running("run_1"));
    await t.show(ended("run_1"));
    await t.show(running("run_2"));
    t.advance(COMPACT_WAIT_MS);
    await t.show(running("run_2"));
    let release;
    usageGate.promise = new Promise((r) => (release = r));
    await t.glance(running("run_2", { status: "waiting", pendingRuntimeRequest: { id: "q_1", kind: "user_input", createdAt: new Date(t.now()).toISOString() } }));
    await t.glance(ended("run_2", "completed", t.now()));
    // Reset time: resumed (the pause is gone) while the question's wake is still on its way.
    t.advance(Date.parse(RESET) + RESUME_MARGIN_MS - t.now());
    await t.glance(ended("run_2", "completed", t.now()));
    usageGate.promise = null;
    release();
    await t.flush();
    await t.show(ended("run_2", "completed", t.now()));
    await t.show(ended("run_2", "completed", t.now()));
    assert.ok(!t.state.pauses.a, "resumed");
    assert.equal(texts(t.dispatched).at(-1), RESUME_MESSAGE);
    // Answered before its wake could go out: dropped, and the compaction's end still wakes nobody.
    assert.deepEqual(t.posts.map((p) => p.status), ["paused-low-usage"]);
  });

  it("marks the pause woken when its wake is recorded, so a record written over it never brings it back", async () => {
    const t = setup();
    await t.show(running("run_1"));
    await t.show(ended("run_1"));
    await t.show(ended("run_2", "completed", START + 10_000));
    assert.equal(t.state.pauses.a.woken, true);
    // e.g. a question's wake recorded right after the pause wake's POST.
    t.state.threads.a = { bot: "CoreBot", key: "question:q_9", status: "question-pending", at: new Date(t.now()).toISOString(), outcome: "notified" };
    await t.show(ended("run_2", "completed", START + 10_000));
    assert.equal(t.posts.filter((p) => p.status === "paused-low-usage").length, 1);
  });

  it("asks nothing and sends nothing in a dry run", async () => {
    const t = setup({ dryRun: true });
    await t.show(running("run_1"));
    assert.equal(t.dispatched.length, 0);
    assert.ok(t.logs.some((l) => l.event === "pause-dry-run"));
  });

  it("carries on after a restart from the state file", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-pause-"));
    try {
      const first = setup();
      await first.show(running("run_1"));
      await first.show(ended("run_1"));
      await first.show(ended("run_2", "completed", START + 10_000));
      const file = path.join(dir, "notify-state.json");
      writeNotifyState(first.state, { stateFile: file });
      const saved = readNotifyState({ stateFile: file }).state;
      assert.equal(saved.pauses.a.phase, "paused");
      assert.equal(pauseView("a", { stateFile: file }).resumeAt, first.posts[0].resumeAt);
      // A new watcher at the resume time resumes the thread.
      // The bot read the pause wake (else it would be re-sent, like any unread wake).
      const second = setup({ state: saved, lastReadAt: () => new Date(START + 20_000).toISOString() });
      second.advance(Date.parse(RESET) + RESUME_MARGIN_MS - second.now());
      await second.show(ended("run_2", "completed", START + 10_000));
      assert.deepEqual(texts(second.dispatched), [RESUME_MESSAGE]);
      assert.equal(second.posts.length, 0, "the pause wake is not sent twice");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  // A window already at 0% left (100% used) is below any threshold, whatever the turn is doing. Seen on a Claude thread with
  // 10% / 1% (set on the thread): weekly usage reached 0% left while a subagent held its turn, the thread kept running, and it was asked only on
  // its next run.
  describe("a weekly window already at 0% left", () => {
    const THRESHOLDS = { pauseAt: 10, pauseAtWeekly: 1, percentLeft: () => 60, weeklyLeft: () => 0 };
    /** A passive pull-request watch holding a turn's wake while `held.on` (arms the pause without waking the thread). */
    const heldWork = (held) => () => (held.on ? [{ kind: "monitor", awaited: true, description: "pr watch" }] : []);

    it("is below the threshold, read as raw usage (100% used) or as a number", async () => {
      assert.deepEqual(lowUsage(claudeWindows(fiveHour(60), sevenDay(0)), { session: 10, weekly: 1 }).windows.map((w) => [w.id, w.scope, w.pauseAt, w.percentLeft]), [["seven_day", "weekly", 1, 0]]);
      const provider = () => ({
        driver: "claudeAgent",
        auth: { status: "authenticated" },
        usageLimits: {
          checkedAt: new Date(START).toISOString(),
          windows: [
            { id: "five_hour", label: "Session", kind: "session", usedPercent: 40, resetsAt: RESET },
            { id: "seven_day", label: "Weekly", kind: "weekly", usedPercent: 100, resetsAt: WEEKLY_RESET },
          ],
        },
      });
      const reader = createUsageReader({ read: async () => [usageAccount(provider(), "claudeAgent")], ttlMs: 0, now: () => START });
      const t = setup({ pauseAt: 10, pauseAtWeekly: 1, usageForWake: reader.forWake });
      await t.show(running("run_1"));
      assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE], "asked at once");
      assert.deepEqual([t.state.pauses.a.pauseWindow, t.state.pauses.a.percentLeft], ["weekly", 0]);
    });

    it("records a pause for a turn that ended while its usage was read, so the next run is asked as it starts", async () => {
      const usageGate = {};
      const t = setup({ ...THRESHOLDS, usageGate });
      let open;
      usageGate.promise = new Promise((r) => (open = r));
      await t.glance(running("run_1"));
      await t.glance(ended("run_1"));
      open();
      usageGate.promise = null;
      await t.flush();
      assert.deepEqual(t.dispatched, [], "nothing to ask: the turn is over");
      assert.equal(t.state.pauses.a.phase, "armed");
      assert.ok(t.logs.some((l) => l.event === "pause-armed" && l.reason === "turn-ended" && l.pauseWindow === "weekly"));
      // A new run starts: asked in the pass that sees it, not on the next 30 s look.
      await t.show(running("run_2"));
      assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE]);
      assert.deepEqual([t.state.pauses.a.phase, t.state.pauses.a.runId, t.state.pauses.a.asked], ["asked", "run_2", "steer"]);
    });

    it("records a pause for a turn held for a passive watch, shows it in read, and asks the next run", async () => {
      const held = { on: true };
      const t = setup({ ...THRESHOLDS, pendingWork: heldWork(held) });
      await t.show(ended("run_1"));
      assert.deepEqual(t.dispatched, []);
      assert.equal(t.state.pauses.a.phase, "armed", "recorded though no turn is running");
      assert.ok(t.logs.some((l) => l.event === "pause-armed" && l.reason === "held-for-work"));
      const dir = mkdtempSync(path.join(tmpdir(), "gd-pause-"));
      try {
        const file = path.join(dir, "notify-state.json");
        writeNotifyState(t.state, { stateFile: file });
        const view = pauseView("a", { stateFile: file });
        assert.deepEqual([view.phase, view.pauseWindow, view.pauseAt, view.percentLeft], ["armed", "weekly", 1, 0], "read shows it");
        assert.deepEqual(view.thresholds, { session: 10, weekly: 1 });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
      // Looked at again before the next run: still recorded once, nothing sent.
      t.advance(PAUSE_CHECK_MS);
      await t.show(ended("run_1"));
      assert.equal(t.logs.filter((l) => l.event === "pause-armed").length, 1);
      assert.deepEqual(t.dispatched, []);
      // The subagent's report starts the next run: it is asked, and the pause goes on as any.
      await t.show(running("run_2"));
      assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE]);
      held.on = false;
      const endMs = t.now();
      await t.show(ended("run_2", "completed", endMs));
      assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE, "/compact"]);
      assert.equal(t.state.pauses.a.phase, "compacting");
      assert.equal(t.state.pauses.a.pauseWindow, "weekly");
    });

    it("holds nothing for an armed pause: the turn's own wake goes out as usual once the work is done", async () => {
      const held = { on: true };
      const t = setup({ ...THRESHOLDS, pendingWork: heldWork(held) });
      await t.show(ended("run_1"));
      assert.equal(t.state.pauses.a.phase, "armed");
      assert.deepEqual(t.posts, [], "held for the subagent");
      held.on = false;
      t.advance(PAUSE_CHECK_MS);
      await t.show(ended("run_1"));
      assert.deepEqual(t.posts.map((p) => p.status), ["completed"]);
      assert.equal(t.state.pauses.a.phase, "armed", "still recorded for the next run");
    });

    it("records a pause while a follow-up waits behind the running turn, and asks the follow-up once it runs", async () => {
      const t = setup(THRESHOLDS);
      // run_1 is running; run_2 (a follow-up) is already the latest.
      await t.show(running("run_1", { latestRunId: "run_2" }));
      assert.deepEqual(t.dispatched, [], "the ask would wrap up the running turn while the follow-up runs unasked");
      assert.equal(t.state.pauses.a.phase, "armed");
      assert.ok(t.logs.some((l) => l.event === "pause-armed" && l.reason === "run-queued"));
      await t.show(running("run_2"));
      assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE]);
      assert.deepEqual([t.state.pauses.a.phase, t.state.pauses.a.runId], ["asked", "run_2"]);
    });

    it("drops an armed pause once usage is back above the thresholds, so the next run is not asked", async () => {
      let weekly = 0;
      const held = { on: true };
      const t = setup({ ...THRESHOLDS, weeklyLeft: () => weekly, pendingWork: heldWork(held) });
      await t.show(ended("run_1"));
      assert.equal(t.state.pauses.a.phase, "armed");
      weekly = 40;
      t.advance(PAUSE_CHECK_MS);
      await t.show(ended("run_1"));
      assert.equal(t.state.pauses.a, undefined);
      assert.deepEqual(t.logs.filter((l) => l.event === "pause-dropped").map((l) => l.reason), ["recovered"]);
      await t.show(running("run_2"));
      assert.deepEqual(t.dispatched, []);
    });

    it("drops an armed pause once the threshold that tripped it is turned off", async () => {
      let mine = {};
      const held = { on: true };
      const t = setup({ ...THRESHOLDS, own: () => mine, pendingWork: heldWork(held) });
      await t.show(ended("run_1"));
      assert.equal(t.state.pauses.a.phase, "armed");
      mine = { pauseAtWeekly: null };
      await t.show(ended("run_1"));
      assert.equal(t.state.pauses.a, undefined);
      assert.deepEqual(t.logs.filter((l) => l.event === "pause-dropped").map((l) => l.reason), ["off"]);
      await t.show(running("run_2"));
      assert.deepEqual(t.dispatched, [], "weekly is off, the 5-hour window is fine");
    });

    it("keeps what read shows about an armed pause current", async () => {
      let weekly = 0;
      const held = { on: true };
      const t = setup({ ...THRESHOLDS, pauseAtWeekly: 3, weeklyLeft: () => weekly, pendingWork: heldWork(held) });
      await t.show(ended("run_1"));
      assert.equal(t.state.pauses.a.percentLeft, 0);
      weekly = 1.5;
      t.advance(PAUSE_CHECK_MS);
      await t.show(ended("run_1"));
      assert.equal(t.state.pauses.a.percentLeft, 1.5);
      assert.equal(t.logs.filter((l) => l.event === "pause-armed").length, 1, "armed once");
    });

    it("looks at an armed pause's run once when the provider can't steer it: no repeated pause-not-asked", async () => {
      const held = { on: true };
      const t = setup({ ...THRESHOLDS, steer: false, pendingWork: heldWork(held) });
      await t.show(ended("run_1"));
      assert.equal(t.state.pauses.a.phase, "armed");
      await t.show(running("run_2"));
      for (let i = 0; i < 3; i++) {
        t.advance(PAUSE_CHECK_MS);
        await t.show(running("run_2"));
      }
      assert.deepEqual(t.dispatched, []);
      assert.equal(t.logs.filter((l) => l.event === "pause-not-asked").length, 1, "once per run");
      assert.equal(t.state.pauses.a, undefined, "nothing left to wait for: the pause ends with the run that can't be asked");
      assert.deepEqual(t.logs.filter((l) => l.event === "pause-dropped").map((l) => l.reason), ["cannot-steer"]);
    });

    it("arms nothing for a turn that ended other than completed", async () => {
      const t = setup(THRESHOLDS);
      await t.glance(running("run_1"));
      await t.show(ended("run_1", "failed"));
      assert.equal(t.state.pauses.a, undefined);
    });

    it("leaves an idle thread alone, and records nothing in a dry run", async () => {
      const idle = setup(THRESHOLDS);
      await idle.show(ended("run_1"));
      assert.equal(idle.state.pauses.a, undefined, "not busy, not held: no look at all");
      const held = { on: true };
      const dry = setup({ ...THRESHOLDS, dryRun: true, pendingWork: heldWork(held) });
      await dry.show(ended("run_1"));
      assert.equal(dry.state.pauses.a, undefined);
      assert.ok(dry.logs.some((l) => l.event === "pause-dry-run"), "logged, as for a running turn");
    });
  });

  describe("idle thread with background subagents/tasks running", () => {
    const LOW5H = { pauseAt: 10, percentLeft: () => 3, weeklyLeft: () => 80 };
    const subagentWork = (on) => () => (on.value ? [{ id: "sub_1", kind: "subagent", awaited: true, description: "review subagent" }] : []);

    it("armed pause on an idle Claude thread with background subagents sends the pause message, compacts, wakes and resumes", async () => {
      const bg = { value: true };
      let pct = 3;
      const t = setup({ ...LOW5H, percentLeft: () => pct, steer: false, pendingWork: subagentWork(bg) });
      // Seed an armed pause (as if armed earlier while the main turn ended or before restart).
      t.state.pauses = {
        a: {
          bot: "CoreBot",
          phase: "armed",
          pauseAt: 10,
          pauseWindow: "session",
          thresholds: { session: 10, weekly: 2 },
          instanceId: "claudeAgent",
          model: null,
          percentLeft: 3,
          resetAt: RESET,
          windows: [{ id: "five_hour", label: "Session", kind: "session", scope: "session", pauseAt: 10, percentLeft: 3, resetsAt: RESET }],
          armedAt: new Date(START - 60_000).toISOString(),
        },
      };
      // Main turn already completed, thread is idle, but review subagents are still running.
      await t.show(ended("run_1"));
      assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE], "graceful pause message sent immediately");
      assert.deepEqual(t.dispatched[0].dispatchMode, { type: "start_immediately" });
      assert.equal(t.state.pauses.a.phase, "asked");
      assert.equal(t.state.pauses.a.asked, "start");
      assert.equal(t.state.pauses.a.startTurn, true);

      // Re-evaluating before the new turn appears must NOT send a duplicate pause message.
      t.advance(PAUSE_CHECK_MS);
      await t.show(ended("run_1"));
      assert.equal(t.dispatched.length, 1, "no duplicate while waiting for started turn");

      // The pause message starts run_2 (with userMessageId === our messageId): verified via projection and adopted.
      t.pastRuns.push({ id: "run_2", status: "running", userMessageId: t.dispatched[0].messageId });
      await t.show(running("run_2"));
      assert.equal(t.state.pauses.a.pauseRunId, "run_2");
      assert.equal(t.dispatched.length, 1);

      // run_2 finishes while subagents are still winding down: waits until background work clears.
      t.pastRuns[0].status = "completed";
      await t.show(ended("run_2", "completed", t.now()));
      assert.equal(t.state.pauses.a.phase, "asked");
      assert.equal(t.dispatched.length, 1);

      // Subagents stop: compacts run_2, wakes bot with paused-low-usage, then resumes after reset.
      bg.value = false;
      await t.show(ended("run_2", "completed", t.now()));
      assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE, "/compact"]);
      assert.equal(t.state.pauses.a.phase, "compacting");
      assert.equal(t.state.pauses.a.endedRunId, "run_2");

      await t.show(ended("run_3", "completed", t.now()));
      assert.equal(t.state.pauses.a.phase, "paused");
      assert.deepEqual(t.posts.map((p) => p.status), ["paused-low-usage"]);

      // After reset: resumes cleanly.
      pct = 80;
      t.advance(Date.parse(RESET) + RESUME_MARGIN_MS - t.now());
      await t.show(ended("run_3", "completed", t.now() - 10_000));
      assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE, "/compact", RESUME_MESSAGE]);
      assert.equal(t.state.pauses.a, undefined);
    });

    it("starts the graceful pause from unpaused too, even after a cannot-steer running turn on Claude", async () => {
      const bg = { value: true };
      const t = setup({ ...LOW5H, steer: false, pendingWork: subagentWork(bg) });
      // Running turn on Claude cannot be steered -> pause-not-asked (notSteerable set for run_1).
      await t.show(running("run_1"));
      assert.deepEqual(t.dispatched, []);
      assert.ok(t.logs.some((l) => l.event === "pause-not-asked" && l.reason === "cannot-steer"));

      // Main turn ends completed, leaving background subagents running: once idle, Claude CAN accept start_immediately.
      t.advance(PAUSE_CHECK_MS);
      await t.show(ended("run_1"));
      assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE]);
      assert.deepEqual(t.dispatched[0].dispatchMode, { type: "start_immediately" });
      assert.equal(t.state.pauses.a.phase, "asked");
      assert.equal(t.state.pauses.a.asked, "start");
    });

    it("does not touch an idle thread with no background work (armed or unpaused)", async () => {
      const t = setup({ ...LOW5H, steer: false, pendingWork: () => [] });
      await t.show(ended("run_1"));
      assert.deepEqual(t.dispatched, []);
      assert.equal(t.state.pauses.a, undefined);

      // Even with an armed pause, an idle thread with no background work is left alone.
      t.state.pauses = {
        a: {
          bot: "CoreBot",
          phase: "armed",
          pauseAt: 10,
          pauseWindow: "session",
          thresholds: { session: 10, weekly: 2 },
          instanceId: "claudeAgent",
          model: null,
          percentLeft: 3,
          resetAt: RESET,
          windows: [{ id: "five_hour", label: "Session", kind: "session", scope: "session", pauseAt: 10, percentLeft: 3, resetsAt: RESET }],
          armedAt: new Date(START - 60_000).toISOString(),
        },
      };
      t.advance(PAUSE_CHECK_MS);
      await t.show(ended("run_1"));
      assert.deepEqual(t.dispatched, [], "no pause message for idle thread with no background work");
      assert.equal(t.state.pauses.a.phase, "armed");
    });

    it("retries a failed send with the same ids and never sends duplicates after giving up", async () => {
      const bg = { value: true };
      const t = setup({ ...LOW5H, steer: false, failAsks: 1, pendingWork: subagentWork(bg) });
      await t.show(ended("run_1"));
      assert.deepEqual(t.dispatched, [], "first attempt failed");
      assert.equal(t.state.pauses.a.phase, "asked");
      assert.equal(t.state.pauses.a.asked, undefined);
      const firstIds = [t.state.pauses.a.commandId, t.state.pauses.a.messageId];

      // Retry after RETRY_MS reuses the same commandId and messageId.
      t.advance(10_000);
      await t.show(ended("run_1"));
      assert.equal(t.dispatched.length, 1);
      assert.deepEqual([t.dispatched[0].commandId, t.dispatched[0].messageId], firstIds);
      assert.equal(t.state.pauses.a.asked, "start");
    });

    it("drops an unsent startTurn ask without sending if background work finishes before retry", async () => {
      const bg = { value: true };
      const t = setup({ ...LOW5H, steer: false, failAsks: 1, pendingWork: subagentWork(bg) });
      await t.show(ended("run_1"));
      assert.equal(t.state.pauses.a.phase, "asked");
      bg.value = false;
      t.advance(10_000);
      await t.show(ended("run_1"));
      assert.deepEqual(t.dispatched, []);
      assert.equal(t.state.pauses.a, undefined);
      assert.deepEqual(t.logs.filter((l) => l.event === "pause-dropped").map((l) => l.reason), ["ended-on-its-own"]);
    });

    it("dry run logs pause-dry-run once for an idle thread with background work and dispatches nothing", async () => {
      const bg = { value: true };
      const t = setup({ ...LOW5H, dryRun: true, pendingWork: subagentWork(bg) });
      await t.show(ended("run_1"));
      t.advance(PAUSE_CHECK_MS);
      await t.show(ended("run_1"));
      assert.deepEqual(t.dispatched, []);
      assert.equal(t.logs.filter((l) => l.event === "pause-dry-run").length, 1);
    });

    it("does not adopt an unrelated run as the pause turn; adopts only the run matching messageId", async () => {
      const bg = { value: true };
      const t = setup({ ...LOW5H, steer: false, pendingWork: subagentWork(bg) });
      await t.show(ended("run_1"));
      assert.equal(t.dispatched.length, 1);
      const askMsgId = t.dispatched[0].messageId;

      // An unrelated run (e.g. subagent completion) appears and finishes first: must NOT be adopted or compacted.
      t.pastRuns.push({ id: "run_2", status: "completed", userMessageId: "unrelated-subagent-msg" });
      bg.value = false;
      await t.show(ended("run_2", "completed", t.now()));
      assert.equal(t.state.pauses.a.pauseRunId, undefined, "unrelated run not adopted");
      assert.equal(t.state.pauses.a.phase, "asked");
      assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE], "unrelated run not compacted");

      // Once our pause message's own run appears (after retry backoff), it IS adopted and compacted on completion.
      t.pastRuns.push({ id: "run_3", status: "completed", userMessageId: askMsgId });
      t.advance(10_000);
      await t.show(ended("run_3", "completed", t.now()));
      assert.equal(t.state.pauses.a.pauseRunId, "run_3");
      assert.equal(t.state.pauses.a.phase, "compacting");
      assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE, "/compact"]);
    });

    it("reconciles a lost dispatch ack / restart before asked is persisted without dropping or duplicating", async () => {
      const bg = { value: true };
      const state = {
        createdAt: T0,
        threads: {},
        pauses: {
          a: {
            bot: "CoreBot",
            phase: "asked",
            runId: "run_1",
            startTurn: true,
            pauseAt: 10,
            pauseWindow: "session",
            thresholds: { session: 10, weekly: 2 },
            instanceId: "claudeAgent",
            model: null,
            percentLeft: 3,
            resetAt: RESET,
            windows: [{ id: "five_hour", label: "Session", kind: "session", scope: "session", pauseAt: 10, percentLeft: 3, resetsAt: RESET }],
            askedAt: new Date(START - 5_000).toISOString(),
            commandId: "cmd_lost",
            messageId: "msg_lost",
            attempts: 1,
          },
        },
        pauseAsked: { a: "run_1" },
      };
      const t = setup({ ...LOW5H, steer: false, state, pendingWork: subagentWork(bg) });
      // T3 already accepted msg_lost and started run_2 before the watcher restarted.
      t.pastRuns.push({ id: "run_2", status: "running", userMessageId: "msg_lost" });
      await t.show(running("run_2"));
      assert.deepEqual(t.dispatched, [], "no duplicate send");
      assert.equal(t.state.pauses.a.phase, "asked");
      assert.equal(t.state.pauses.a.asked, "start");
      assert.equal(t.state.pauses.a.pauseRunId, "run_2");
      assert.equal(t.state.pauseAsked.a, "run_2");
    });

    it("validates fresher projection before dispatching start_immediately (stale snapshot on initial send and retry)", async () => {
      // Case 1: projection shows pendingBackgroundTasks already cleared while shell snapshot is stale.
      const cleared = setup({
        ...LOW5H,
        steer: false,
        pendingWork: t3PendingWork,
        projection: (live, runs) => ({
          ...projectionFor(live, { steer: false, runs }),
          thread: { id: "a", latestRunId: "run_1", pendingBackgroundTasks: [] },
        }),
      });
      await cleared.show(ended("run_1", "completed", START, { pendingBackgroundTasks: [{ taskId: "sub_1", kind: "subagent", awaited: true }] }));
      assert.deepEqual(cleared.dispatched, [], "no send when projection shows background work cleared");
      assert.equal(cleared.state.pauses.a, undefined);

      // Case 2: projection shows only a passive PR watch left.
      const watchOnly = setup({
        ...LOW5H,
        steer: false,
        pendingWork: t3PendingWork,
        projection: (live, runs) => ({
          ...projectionFor(live, { steer: false, runs }),
          thread: { id: "a", latestRunId: "run_1", pendingBackgroundTasks: [{ taskId: "pull-request-watch:o/r#1", kind: "monitor", awaited: true }] },
        }),
      });
      await watchOnly.show(ended("run_1", "completed", START, { pendingBackgroundTasks: [{ taskId: "sub_1", kind: "subagent", awaited: true }] }));
      assert.deepEqual(watchOnly.dispatched, [], "no send when projection has only passive PR watch");

      // Case 3: projection shows a queued follow-up or newer completed run on retry.
      let projRuns = [{ id: "run_1", status: "completed" }];
      const retryStale = setup({
        ...LOW5H,
        steer: false,
        failAsks: 1,
        pendingWork: t3PendingWork,
        projection: (live) => ({
          ...projectionFor(live, { steer: false, runs: projRuns }),
          thread: { id: "a", latestRunId: "run_1", pendingBackgroundTasks: [{ taskId: "sub_1", kind: "subagent", awaited: true }] },
        }),
      });
      await retryStale.show(ended("run_1", "completed", START, { pendingBackgroundTasks: [{ taskId: "sub_1", kind: "subagent", awaited: true }] }));
      assert.equal(retryStale.state.pauses.a.phase, "asked");
      projRuns = [{ id: "run_1", status: "completed" }, { id: "run_2", status: "queued" }];
      retryStale.advance(10_000);
      await retryStale.show(ended("run_1", "completed", START, { pendingBackgroundTasks: [{ taskId: "sub_1", kind: "subagent", awaited: true }] }));
      assert.deepEqual(retryStale.dispatched, [], "retry sees queued run in projection and drops");
      assert.equal(retryStale.state.pauses.a, undefined);
      assert.deepEqual(retryStale.logs.filter((l) => l.event === "pause-dropped").map((l) => l.reason), ["moved-on"]);
    });

    it("bounds waiting for a started pause turn to land (releases hold and drops start-timeout)", async () => {
      const bg = { value: true };
      const t = setup({ ...LOW5H, steer: false, pendingWork: subagentWork(bg) });
      await t.show(ended("run_1"));
      assert.equal(t.state.pauses.a.asked, "start");
      const msgId = t.dispatched[0].messageId;

      // Background work clears but T3 never creates a run for our start message: after START_LAND_MS, drop and release wake.
      bg.value = false;
      t.advance(START_LAND_MS);
      await t.show(ended("run_1"));
      assert.equal(t.state.pauses.a, undefined);
      assert.deepEqual(t.logs.filter((l) => l.event === "pause-dropped").map((l) => l.reason), ["start-timeout"]);
      assert.deepEqual(t.posts.map((p) => p.status), ["completed"], "original completion wake released");

      // If our message does land late as run_2, askIds prevents asking it again.
      t.pastRuns.push({ id: "run_2", status: "running", userMessageId: msgId });
      t.advance(PAUSE_CHECK_MS);
      await t.show(running("run_2"));
      assert.equal(t.dispatched.length, 1, "late landing of dropped ask is never asked again");
    });

    it("stops retrying after MAX_PAUSE_DISPATCHES failures, reconciles for START_LAND_MS, then drops ask-failed without duplicates", async () => {
      const bg = { value: true };
      const t = setup({ ...LOW5H, steer: false, failAsks: 5, pendingWork: subagentWork(bg) });
      await t.show(ended("run_1"));
      t.advance(10_000);
      await t.show(ended("run_1"));
      t.advance(10_000);
      await t.show(ended("run_1"));
      assert.equal(t.state.pauses.a.phase, "asked", "stays in reconciliation window after 3rd failure");
      assert.ok(t.state.pauses.a.askExhaustedAt);
      assert.equal(t.logs.filter((l) => l.event === "pause-ask-failed").length, 3, "no 4th send");

      // After START_LAND_MS with no matching run in projection, drops ask-failed.
      t.advance(START_LAND_MS);
      await t.show(ended("run_1"));
      assert.equal(t.state.pauses.a, undefined);
      assert.deepEqual(t.logs.filter((l) => l.event === "pause-dropped").map((l) => l.reason), ["ask-failed"]);
      // Subsequent checks for run_1 do not re-attempt because pauseAsked records run_1.
      t.advance(PAUSE_CHECK_MS);
      await t.show(ended("run_1"));
      assert.equal(t.state.pauses.a, undefined);
      assert.equal(t.logs.filter((l) => l.event === "pause-ask-failed").length, 3);
    });

    it("adopts a run from the final retry if its ack was lost, even before the shell snapshot catches up", async () => {
      const bg = { value: true };
      const t = setup({ ...LOW5H, steer: false, failAsks: 3, pendingWork: subagentWork(bg) });
      await t.show(ended("run_1"));
      t.advance(10_000);
      await t.show(ended("run_1"));
      t.advance(10_000);
      await t.show(ended("run_1"));
      const msgId = t.state.pauses.a.messageId;
      assert.ok(t.state.pauses.a.askExhaustedAt);

      // T3 actually accepted the 3rd send: projection shows run_2 past original askedAt + START_LAND_MS while shell STILL shows run_1.
      t.pastRuns.push({ id: "run_2", status: "running", userMessageId: msgId });
      t.advance(START_LAND_MS - 15_000);
      await t.show(ended("run_1"));
      assert.equal(t.state.pauses.a.phase, "asked", "does not drop moved-on or start-timeout while shell still shows run_1");
      assert.equal(t.state.pauses.a.asked, "start");
      assert.equal(t.state.pauses.a.pauseRunId, "run_2");
      assert.ok(t.state.pauses.a.adoptedAt);
      assert.equal(t.state.pauses.a.askExhaustedAt, undefined);

      // Shell catches up to run_2 completing and background work clearing -> compacts cleanly.
      bg.value = false;
      t.pastRuns[0].status = "completed";
      await t.show(ended("run_2", "completed", t.now()));
      assert.equal(t.state.pauses.a.phase, "compacting");
      assert.deepEqual(texts(t.dispatched), ["/compact"]);
    });

    it("expires an acknowledged startTurn pause at START_LAND_MS even if projection reads keep failing", async () => {
      const bg = { value: true };
      let failProj = false;
      const t = setup({
        ...LOW5H,
        steer: false,
        pendingWork: subagentWork(bg),
        projection: (live, runs) => {
          if (failProj) throw new Error("projection unavailable");
          return projectionFor(live, { steer: false, runs });
        },
      });
      await t.show(ended("run_1"));
      assert.equal(t.state.pauses.a.asked, "start");
      failProj = true;
      bg.value = false;
      t.advance(START_LAND_MS);
      await t.show(ended("run_1"));
      assert.equal(t.state.pauses.a, undefined, "dropped despite failed projection read");
      assert.deepEqual(t.logs.filter((l) => l.event === "pause-dropped").map((l) => l.reason), ["start-timeout"]);
    });

    it("triggers on raw T3 command, background_task, and progress-monitor entries, but only arms on passive PR watch", async () => {
      for (const [label, task] of [
        ["command", { taskId: "cmd_1", kind: "command", awaited: true, description: "npm test" }],
        ["background_task", { taskId: "bg_1", kind: "background_task", awaited: true, description: "worker" }],
        ["progress monitor", { taskId: "mon_1", kind: "monitor", awaited: false, description: "tail build" }],
      ]) {
        const t = setup({ ...LOW5H, steer: false, pendingWork: t3PendingWork });
        await t.show(ended("run_1", "completed", START, { pendingBackgroundTasks: [task] }));
        assert.deepEqual(texts(t.dispatched), [PAUSE_MESSAGE], `${label} sends pause message`);
        assert.equal(t.state.pauses.a.phase, "asked", label);
      }
      const watch = setup({ ...LOW5H, steer: false, pendingWork: t3PendingWork });
      await watch.show(ended("run_1", "completed", START, { pendingBackgroundTasks: [{ taskId: "pull-request-watch:o/r#1", kind: "monitor", awaited: true }] }));
      assert.deepEqual(watch.dispatched, [], "passive PR watch sends nothing");
      assert.equal(watch.state.pauses.a.phase, "armed", "passive PR watch only arms");
    });
  });

});
