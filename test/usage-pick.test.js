// Over 400 lines: covers pace math, difficulty tiers 1-5, review role, session floors, load tie-breaking, settings overrides, CLI `pick`, `launch --model auto`, `next` and `batch`.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_PICK_DIFFICULTIES,
  DEFAULT_PICK_FLOORS,
  DEFAULT_PICK_ROLES,
  DEFAULT_TIE_WINDOW_PERCENT,
  DEFAULT_WEEKLY_WINDOW_MS,
  resolvePickConfig,
} from "../lib/usage/pick-config.js";
import { countWorkingThreads, pickCandidate, readWorkingThreads } from "../lib/usage/pick.js";
import { computeWeeklyPace } from "../lib/usage/pick-evaluate.js";
import { usageSummary as codexUsageSummary } from "../lib/backend/codex/usage.js";
import { summarizeProvider } from "../lib/backend/t3/usage.js";
import { BACKEND_ENV, registerBackend } from "../lib/backend/index.js";
import { run as launch } from "../lib/cli/commands/launch.js";
import { run as next } from "../lib/cli/commands/next.js";
import { run as pickCmd } from "../lib/cli/commands/pick.js";
import { run as batch } from "../lib/cli/commands/batch.js";
import { setBotName } from "../lib/state/bots.js";
import { botThreads } from "../lib/state/thread-store.js";
import { cliEnv, withHome } from "./cli-env.js";
import { BOT_ID, OTHER_THREAD_ID, PROJECT_UUID, THREAD_ID } from "./fixtures.js";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "grokbot-dispatcher.mjs");
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const NOW = Date.parse("2026-11-20T12:00:00.000Z");
const isoIn = (ms) => new Date(NOW + ms).toISOString();

function win(id, remainingPercent, resetsAt, extra = {}) {
  return {
    id,
    label: extra.label ?? id,
    kind: extra.kind ?? "weekly",
    usedPercent: extra.usedPercent ?? 100 - remainingPercent,
    remainingPercent,
    ...(resetsAt !== undefined ? { resetsAt } : {}),
  };
}

function account(instanceId, windows, extra = {}) {
  return {
    instanceId,
    driver: extra.driver ?? instanceId,
    displayName: extra.displayName ?? instanceId,
    email: extra.email ?? "alex@example.com",
    authStatus: extra.authStatus ?? "authenticated",
    limitsAvailable: extra.limitsAvailable ?? windows.length > 0,
    limitsNotice: extra.limitsNotice ?? (windows.length > 0 ? null : "empty"),
    windows,
    minRemainingPercent: windows.length ? Math.min(...windows.map((w) => w.remainingPercent)) : null,
  };
}

function runCli(args, env) {
  return new Promise((resolve) => {
    execFile(process.execPath, [BIN, ...args], { env, encoding: "utf8", timeout: 30_000 }, (error, stdout, stderr) => {
      resolve({ code: error ? error.code : 0, json: JSON.parse(stdout), stdout, stderr });
    });
  });
}

describe("usage pick: weekly pace math", () => {
  it("fresh window: 100% left with 7 days until reset gives expected 100% and 0 slack", () => {
    const p = computeWeeklyPace(win("seven_day", 100, isoIn(7 * DAY_MS)), { nowMs: NOW });
    assert.deepEqual([p.weeklyLeft, p.expectedLeft, p.slack, p.resetMissing, p.expired], [100, 100, 0, false, false]);
  });

  it("half-way: on pace, behind pace (positive slack) and ahead of pace (negative slack)", () => {
    const onPace = computeWeeklyPace(win("seven_day", 50, isoIn(3.5 * DAY_MS)), { nowMs: NOW });
    assert.deepEqual([onPace.expectedLeft, onPace.slack], [50, 0]);

    const behind = computeWeeklyPace(win("seven_day", 75, isoIn(3.5 * DAY_MS)), { nowMs: NOW });
    assert.deepEqual([behind.expectedLeft, behind.slack], [50, 25]);

    const ahead = computeWeeklyPace(win("seven_day", 20, isoIn(3.5 * DAY_MS)), { nowMs: NOW });
    assert.deepEqual([ahead.expectedLeft, ahead.slack], [50, -30]);
  });

  it("missing reset time: untouched 100% gets 0 slack, partial usage gets conservative negative slack", () => {
    const untouched = computeWeeklyPace(win("gemini-weekly", 100, null), { nowMs: NOW });
    assert.deepEqual([untouched.weeklyLeft, untouched.expectedLeft, untouched.slack, untouched.resetMissing], [100, null, 0, true]);

    const partial = computeWeeklyPace({ id: "gemini-weekly", remainingPercent: 70 }, { nowMs: NOW });
    assert.deepEqual([partial.weeklyLeft, partial.expectedLeft, partial.slack, partial.resetMissing], [70, null, -30, true]);
  });

  it("expired reset time counts as freshly reset (no stale surplus) and >7d clock skew clamps to 100%", () => {
    const expired = computeWeeklyPace(win("seven_day", 85, isoIn(-2 * HOUR_MS)), { nowMs: NOW });
    assert.deepEqual([expired.weeklyLeft, expired.expectedLeft, expired.slack, expired.expired], [100, 100, 0, true]);

    const skew = computeWeeklyPace(win("seven_day", 90, isoIn(DEFAULT_WEEKLY_WINDOW_MS + HOUR_MS)), { nowMs: NOW });
    assert.deepEqual([skew.expectedLeft, skew.slack], [100, -10]);
  });

  it("prefers unrounded usedPercent over rounded remainingPercent, and missing usedPercent stays unknown", () => {
    const p = computeWeeklyPace({ id: "secondary", usedPercent: 35.4, remainingPercent: 65, resetsAt: isoIn(3.5 * DAY_MS) }, { nowMs: NOW });
    assert.deepEqual([p.weeklyLeft, p.expectedLeft, p.slack], [64.6, 50, 14.6]);

    // Missing usedPercent in T3 provider summary stays null (never turns into 100% remaining or undefined).
    const summary = summarizeProvider({
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      auth: { status: "authenticated" },
      usageLimits: { windows: [{ id: "five_hour", kind: "session", resetsAt: isoIn(2 * HOUR_MS) }] },
    });
    assert.equal(summary.windows[0].usedPercent, null);
    assert.equal(summary.windows[0].remainingPercent, null);
    assert.equal(summary.minRemainingPercent, null);
  });
});

describe("usage pick: difficulty tiers 1-5, review role, floors, window ids and fallbacks", () => {
  const halfWeek = isoIn(3.5 * DAY_MS);
  const soon5h = isoIn(2 * HOUR_MS);

  it("loads difficulty 1-5 tier table and review role from config/pick.json with no gemini-4-hydrogen or Antigravity Opus", () => {
    const allCandidates = [
      ...Object.values(DEFAULT_PICK_DIFFICULTIES).flat(),
      ...Object.values(DEFAULT_PICK_ROLES).flat(),
    ];
    assert.equal(allCandidates.some((c) => c.model === "gemini-4-hydrogen"), false, "never pick gemini-4-hydrogen");
    assert.equal(allCandidates.some((c) => c.instance === "antigravity" && c.model === "claude-opus-5-5"), false, "never Antigravity Opus");

    assert.deepEqual(
      DEFAULT_PICK_DIFFICULTIES["5"].map((c) => `${c.instance}/${c.model}@${c.effort}`),
      ["claudeAgent/opus@xhigh", "antigravity/gemini-4-neon@high"],
    );
    assert.deepEqual(
      DEFAULT_PICK_DIFFICULTIES["4"].map((c) => `${c.instance}/${c.model}@${c.effort}`),
      ["claudeAgent/opus@high", "antigravity/gemini-4-neon@medium"],
    );
    assert.deepEqual(
      DEFAULT_PICK_DIFFICULTIES["3"].map((c) => `${c.instance}/${c.model}@${c.effort}`),
      ["claudeAgent/opus@medium", "antigravity/gemini-4-neon@medium", "codex/gpt-6.2-sol@medium"],
    );
    for (const tier of ["2", "1"]) {
      assert.deepEqual(
        DEFAULT_PICK_DIFFICULTIES[tier].map((c) => `${c.instance}/${c.model}@${c.effort}`),
        ["claudeAgent/sonnet@high", "antigravity/claude-sonnet-5-5@high", "codex/gpt-6.2-sol@medium"],
      );
    }
    assert.deepEqual(Object.keys(DEFAULT_PICK_ROLES), ["review"]);
  });

  it("applies default (15%), --long (20%), --short (10%), --min-session override, and unrounded floor check (85.4% used)", () => {
    const accounts = [
      // 85.4% used -> 14.6% left (even if remainingPercent was rounded to 15), MUST be dropped by 15% floor.
      account("claudeAgent", [
        { id: "five_hour", kind: "session", usedPercent: 85.4, remainingPercent: 15, resetsAt: soon5h },
        win("seven_day", 90, halfWeek),
      ]),
      account("antigravity", [win("gemini-5h", 25, soon5h, { kind: "session" }), win("gemini-weekly", 50, halfWeek)]),
    ];
    const def = pickCandidate({ difficulty: 5, accounts, nowMs: NOW });
    assert.equal(def.difficulty, 5);
    assert.equal(def.instance, "antigravity");
    assert.equal(def.model, "gemini-4-neon");
    assert.equal(def.effort, "high");
    assert.equal(def.floor, DEFAULT_PICK_FLOORS.default);
    assert.equal(def.dropped.length, 1);
    assert.match(def.dropped[0].reason, /14\.6% below 15% floor/);

    // --short lowers floor to 10%: Claude at 14.6% passes and wins on +40% slack with xhigh effort.
    const shortPick = pickCandidate({ difficulty: 5, accounts, short: true, nowMs: NOW });
    assert.equal(shortPick.instance, "claudeAgent");
    assert.equal(shortPick.model, "opus");
    assert.equal(shortPick.effort, "xhigh");
    assert.equal(shortPick.floor, DEFAULT_PICK_FLOORS.short);

    // --long raises floor to 20%: Antigravity at 25% passes, Claude dropped.
    const longPick = pickCandidate({ difficulty: 4, accounts, long: true, nowMs: NOW });
    assert.equal(longPick.instance, "antigravity");
    assert.equal(longPick.effort, "medium");
    assert.equal(longPick.floor, DEFAULT_PICK_FLOORS.long);

    // --min-session 30 drops both -> throws no-eligible-candidate with belowFloor details.
    assert.throws(
      () => pickCandidate({ difficulty: 5, accounts, minSession: "30", nowMs: NOW }),
      (e) => e.code === "no-eligible-candidate" && e.details.belowFloor.length === 2,
    );

    // force: true picks best slack candidate even when all are below floor.
    const forced = pickCandidate({ difficulty: 5, accounts, minSession: "30", force: true, nowMs: NOW });
    assert.equal(forced.instance, "claudeAgent");
    assert.equal(forced.forced, true);
    assert.match(forced.reason, /forced below 30% floor/);
  });

  it("difficulty 3 includes Codex GPT-6.2 Sol medium; difficulty 2/1 uses Sonnet high (Claude + Antigravity 3p) and Codex medium", () => {
    const accounts = [
      account("claudeAgent", [win("five_hour", 50, soon5h, { kind: "session" }), win("seven_day", 40, halfWeek)]),
      account("antigravity", [
        win("gemini-5h", 50, soon5h, { kind: "session" }),
        win("gemini-weekly", 45, halfWeek),
        win("3p-5h", 60, soon5h, { kind: "session" }),
        win("3p-weekly", 92, halfWeek),
      ]),
      account("codex", [win("primary", 70, soon5h, { kind: "session" }), win("secondary", 85, halfWeek)]),
    ];
    // Difficulty 3: Codex (+35% slack) beats Antigravity Neon (-5%) and Claude Opus (-10%).
    const d3 = pickCandidate({ difficulty: 3, accounts, nowMs: NOW });
    assert.equal(d3.instance, "codex");
    assert.equal(d3.model, "gpt-6.2-sol");
    assert.equal(d3.effort, "medium");

    // Prefixed Codex multi-snapshot windows (`<limit>:primary`, `<limit>:secondary`) are enforced by floor in auto-pick.
    const prefixedCodex = [
      account("codex", [win("codex_pro:primary", 1, soon5h, { kind: "session" }), win("codex_pro:secondary", 90, halfWeek)]),
    ];
    assert.throws(
      () => pickCandidate({ difficulty: 3, instance: "codex", accounts: prefixedCodex, nowMs: NOW }),
      (e) => e.code === "no-eligible-candidate" && e.details.belowFloor.length === 1,
    );

    // Difficulty 2 and 1: Antigravity claude-sonnet-5-5 (+42% slack via 3p-weekly) beats Codex (+35%) and Claude Sonnet (-10%).
    for (const d of [2, 1]) {
      const pick = pickCandidate({ difficulty: d, accounts, nowMs: NOW });
      assert.equal(pick.difficulty, d);
      assert.equal(pick.instance, "antigravity");
      assert.equal(pick.model, "claude-sonnet-5-5");
      assert.equal(pick.effort, "high");
      assert.equal(pick.pace.weeklyWindowId, "3p-weekly");
      assert.equal(pick.pace.sessionWindowId, "3p-5h");
    }
  });

  it("ranks weekly-only accounts normally without fallback for every role and difficulty", () => {
    // Weekly window at the configured weeklyWindowId with no session window -> skips session floor, ranks on weekly slack.
    const accounts = [
      account("claudeAgent", [win("seven_day", 90, halfWeek)]), // +40% weekly slack, no 5h window
      account("antigravity", [win("gemini-5h", 50, soon5h, { kind: "session" }), win("gemini-weekly", 55, halfWeek)]), // +5% slack
    ];
    const picked = pickCandidate({ difficulty: 5, accounts, minSession: "50", nowMs: NOW });
    assert.equal(picked.instance, "claudeAgent");
    assert.equal(picked.fallback, undefined);
    assert.equal(picked.pace.weeklyWindowId, "seven_day");
    assert.equal(picked.pace.sessionWindowId, undefined);
    assert.equal(picked.pace.sessionLeft, null);
    assert.equal(picked.pace.slack, 40);
    assert.doesNotMatch(picked.reason, /fallback|session left/);

    // Settings override omitting sessionWindowId also ranks normally on weekly slack.
    const noSessionCfg = {
      pick: {
        difficulties: {
          "5": [
            { instance: "claudeAgent", model: "opus", weeklyWindowId: "seven_day" },
            { instance: "antigravity", model: "gemini-4-neon", sessionWindowId: "gemini-5h", weeklyWindowId: "gemini-weekly" },
          ],
        },
      },
    };
    const pickedNoSess = pickCandidate({ difficulty: 5, accounts, settings: noSessionCfg, nowMs: NOW });
    assert.equal(pickedNoSess.instance, "claudeAgent");
    assert.equal(pickedNoSess.fallback, undefined);
    assert.equal(pickedNoSess.pace.sessionLeft, null);

    // Codex Pro: single weekly window in the `primary` slot (`kind: "weekly"`), no `secondary` window.
    const codexPro = account("codex", [win("primary", 85, halfWeek, { kind: "weekly", label: "Weekly" })]);
    const claudeLower = account("claudeAgent", [win("five_hour", 80, soon5h, { kind: "session" }), win("seven_day", 60, halfWeek)]);
    const claudeHigher = account("claudeAgent", [win("five_hour", 80, soon5h, { kind: "session" }), win("seven_day", 95, halfWeek)]);

    // Review role and coding difficulties (3, 2, 1): Codex Pro wins on +35% slack vs Claude's +10%, not as fallback.
    for (const opts of [{ role: "review" }, { difficulty: 3 }, { difficulty: 2 }, { difficulty: 1 }]) {
      const winPick = pickCandidate({ ...opts, accounts: [codexPro, claudeLower], nowMs: NOW });
      assert.equal(winPick.instance, "codex", JSON.stringify(opts));
      assert.equal(winPick.fallback, undefined);
      assert.equal(winPick.pace.weeklyWindowId, "primary");
      assert.equal(winPick.pace.sessionWindowId, undefined);
      assert.equal(winPick.pace.sessionLeft, null);
      assert.equal(winPick.pace.slack, 35);

      // Loses normally when another account has higher weekly slack.
      const losePick = pickCandidate({ ...opts, accounts: [codexPro, claudeHigher], nowMs: NOW });
      assert.equal(losePick.instance, "claudeAgent", JSON.stringify(opts));
      assert.equal(losePick.fallback, undefined);
      assert.equal(losePick.runnerUp.instance, "codex");
      assert.equal(losePick.runnerUp.slack, 35);
      assert.equal(losePick.runnerUp.sessionLeft, null);
    }

    // Prefixed single-slot weekly Codex Pro (`<limit>:primary`, `kind: "weekly"`).
    const prefixedPro = account("codex", [win("codex_pro:primary", 90, halfWeek, { kind: "weekly" })]);
    const prefixedPick = pickCandidate({ role: "review", accounts: [prefixedPro, claudeLower], nowMs: NOW });
    assert.equal(prefixedPick.instance, "codex");
    assert.equal(prefixedPick.fallback, undefined);
    assert.equal(prefixedPick.pace.weeklyWindowId, "primary");
    assert.equal(prefixedPick.pace.slack, 40);

    // Native codex backend usageSummary marks a 7-day primary window as `kind: "weekly"` so picker ranks it normally.
    const daemonPro = codexUsageSummary({
      rateLimits: {
        planType: "pro",
        primary: { usedPercent: 15, windowDurationMins: 7 * 24 * 60, resetsAt: Math.floor((NOW + 3.5 * DAY_MS) / 1000) },
      },
    });
    assert.equal(daemonPro.windows.length, 1);
    assert.equal(daemonPro.windows[0].kind, "weekly");
    const daemonPick = pickCandidate({ role: "review", accounts: [daemonPro, claudeLower], nowMs: NOW });
    assert.equal(daemonPick.instance, "codex");
    assert.equal(daemonPick.fallback, undefined);
    assert.equal(daemonPick.pace.slack, 35);

    // Mixed prefixed buckets: a weekly `primary` + another bucket's `secondary` must never trip the session floor.
    const mixedWeeklyOnly = account("codex", [
      win("codex:primary", 10, halfWeek, { kind: "weekly" }),
      win("extra:secondary", 80, halfWeek, { kind: "weekly" }),
    ]);
    const mixedPick = pickCandidate({ role: "review", accounts: [mixedWeeklyOnly], nowMs: NOW });
    assert.equal(mixedPick.instance, "codex");
    assert.equal(mixedPick.fallback, undefined);
    assert.equal(mixedPick.forced, undefined);
    assert.equal(mixedPick.pace.weeklyWindowId, "primary");
    assert.equal(mixedPick.pace.weeklyLeft, 10);
    assert.equal(mixedPick.pace.sessionLeft, null);

    // Mixed prefixed buckets: a tighter weekly `primary` must not hide a real session `primary` in another bucket.
    const mixedWithSession = account("codex", [
      win("codex:primary", 5, halfWeek, { kind: "weekly" }),
      win("extra:primary", 8, soon5h, { kind: "session" }),
    ]);
    assert.throws(
      () => pickCandidate({ difficulty: 3, instance: "codex", accounts: [mixedWithSession], nowMs: NOW }),
      (e) => e.code === "no-eligible-candidate" && e.details.belowFloor.length === 1 && e.details.belowFloor[0].percentLeft === 8,
    );

    // Mixed prefixed buckets: an expired weekly `primary` (1% stale) must not mask a live `secondary` (10% left).
    const expiredPrimaryLiveSecondary = account("codex", [
      win("codex:primary", 1, isoIn(-HOUR_MS), { kind: "weekly" }),
      win("extra:secondary", 10, halfWeek, { kind: "weekly" }),
    ]);
    const liveWeeklyPick = pickCandidate({ role: "review", accounts: [expiredPrimaryLiveSecondary], nowMs: NOW });
    assert.equal(liveWeeklyPick.pace.weeklyWindowId, "secondary");
    assert.equal(liveWeeklyPick.pace.weeklyLeft, 10);
    assert.equal(liveWeeklyPick.pace.slack, -40);

    // Mixed prefixed buckets: an expired unreadable `secondary` must not mask a valid live weekly `primary`.
    const expiredUnreadableSecondary = account("codex", [
      { id: "extra:secondary", kind: "weekly", usedPercent: null, remainingPercent: null, resetsAt: isoIn(-HOUR_MS) },
      win("codex:primary", 100, halfWeek, { kind: "weekly" }),
    ]);
    const liveOverUnreadable = pickCandidate({ role: "review", accounts: [expiredUnreadableSecondary], nowMs: NOW });
    assert.equal(liveOverUnreadable.fallback, undefined);
    assert.equal(liveOverUnreadable.pace.weeklyWindowId, "primary");
    assert.equal(liveOverUnreadable.pace.weeklyLeft, 100);
    assert.equal(liveOverUnreadable.pace.slack, 50);
  });

  it("keeps fallback behaviour and accurate missing-window reasons when limits are genuinely missing or invalid", () => {
    const claudeHealthy = account("claudeAgent", [win("five_hour", 80, soon5h, { kind: "session" }), win("seven_day", 55, halfWeek)]);

    // Session-only account (no weekly window at all) -> missing weekly window "secondary", routed to noLimits.
    const sessionOnly = account("codex", [win("primary", 90, soon5h, { kind: "session" })]);
    const withHealthy = pickCandidate({ role: "review", accounts: [sessionOnly, claudeHealthy], nowMs: NOW });
    assert.equal(withHealthy.instance, "claudeAgent");
    assert.ok(withHealthy.dropped.some((d) => d.instance === "codex" && d.reason === 'missing weekly window "secondary"'));

    const aloneSessionOnly = pickCandidate({ role: "review", accounts: [sessionOnly], nowMs: NOW });
    assert.equal(aloneSessionOnly.instance, "codex");
    assert.equal(aloneSessionOnly.fallback, true);
    assert.match(aloneSessionOnly.reason, /missing weekly window "secondary"; only option left/);

    // Invalid weekly window on a Codex Pro weekly-only account names "primary", not "secondary".
    const invalidPro = account("codex", [{ id: "primary", kind: "weekly", usedPercent: null, remainingPercent: null, resetsAt: halfWeek }], { limitsAvailable: true });
    const aloneInvalidPro = pickCandidate({ role: "review", accounts: [invalidPro], nowMs: NOW });
    assert.equal(aloneInvalidPro.instance, "codex");
    assert.equal(aloneInvalidPro.fallback, true);
    assert.match(aloneInvalidPro.reason, /invalid weekly window "primary"; only option left/);

    // Present but unreadable session window still routes to noLimits naming the session window.
    const badSession = account("claudeAgent", [
      { id: "five_hour", kind: "session", usedPercent: null, remainingPercent: null, resetsAt: soon5h },
      win("seven_day", 90, halfWeek),
    ]);
    const agHealthy = account("antigravity", [win("gemini-5h", 50, soon5h, { kind: "session" }), win("gemini-weekly", 55, halfWeek)]);
    const pickedBadSess = pickCandidate({ difficulty: 5, accounts: [badSession, agHealthy], nowMs: NOW });
    assert.equal(pickedBadSess.instance, "antigravity");
    assert.ok(pickedBadSess.dropped.some((d) => d.instance === "claudeAgent" && d.reason === 'invalid session window "five_hour"'));

    // Empty windows array with limitsAvailable: true -> missing weekly window.
    const emptyWindows = account("codex", [], { limitsAvailable: true });
    const aloneEmpty = pickCandidate({ role: "review", accounts: [emptyWindows], nowMs: NOW });
    assert.equal(aloneEmpty.instance, "codex");
    assert.equal(aloneEmpty.fallback, true);
    assert.match(aloneEmpty.reason, /missing weekly window "secondary"; only option left/);

    // Native codex backend preserves an unreadable primary window so the picker falls back instead of skipping the floor.
    const daemonBadPrimary = codexUsageSummary({
      rateLimits: {
        planType: "plus",
        primary: { usedPercent: null, windowDurationMins: 300, resetsAt: Math.floor((NOW + 2 * HOUR_MS) / 1000) },
        secondary: { usedPercent: 10, windowDurationMins: 7 * 24 * 60, resetsAt: Math.floor((NOW + 3.5 * DAY_MS) / 1000) },
      },
    });
    assert.equal(daemonBadPrimary.minRemainingPercent, 90);
    const badDaemonPick = pickCandidate({ role: "review", accounts: [daemonBadPrimary, claudeHealthy], nowMs: NOW });
    assert.equal(badDaemonPick.instance, "claudeAgent");
    assert.ok(badDaemonPick.dropped.some((d) => d.instance === "codex" && d.reason === 'invalid session window "primary"'));

    // Multi-bucket prefixed sessions: an unreadable session window in one bucket is preserved, not hidden by another bucket.
    const mixedBadSession = account("codex", [
      { id: "codex:primary", kind: "session", usedPercent: null, remainingPercent: null, resetsAt: soon5h },
      win("extra:primary", 95, soon5h, { kind: "session" }),
      win("extra:secondary", 90, halfWeek, { kind: "weekly" }),
    ]);
    const mixedBadPick = pickCandidate({ role: "review", accounts: [mixedBadSession, claudeHealthy], nowMs: NOW });
    assert.equal(mixedBadPick.instance, "claudeAgent");
    assert.ok(mixedBadPick.dropped.some((d) => d.instance === "codex" && d.reason === 'invalid session window "primary"'));
  });

  it("matches windows strictly by id, never by label", () => {
    const accounts = [
      account("antigravity", [
        win("3p-5h", 5, soon5h, { kind: "session", label: "Gemini 5h" }),
        win("3p-weekly", 10, halfWeek, { label: "Gemini Weekly" }),
        win("gemini-5h", 80, soon5h, { kind: "session", label: "3p 5h" }),
        win("gemini-weekly", 90, halfWeek, { label: "3p Weekly" }),
      ]),
      account("claudeAgent", [win("five_hour", 50, soon5h, { kind: "session" }), win("seven_day", 50, halfWeek)]),
    ];
    const picked = pickCandidate({ difficulty: 5, accounts, nowMs: NOW });
    assert.equal(picked.instance, "antigravity");
    assert.equal(picked.pace.weeklyWindowId, "gemini-weekly");
    assert.equal(picked.pace.sessionWindowId, "gemini-5h");
    assert.equal(picked.pace.slack, 40);
  });

  it("review role picks highest slack across codex, antigravity neon (medium) and claude opus with reviewMethod", () => {
    const accounts = [
      account("codex", [win("primary", 60, soon5h, { kind: "session" }), win("secondary", 40, halfWeek)]),
      account("antigravity", [win("gemini-5h", 60, soon5h, { kind: "session" }), win("gemini-weekly", 80, halfWeek)]),
      account("claudeAgent", [win("five_hour", 60, soon5h, { kind: "session" }), win("seven_day", 55, halfWeek)]),
    ];
    const picked = pickCandidate({ role: "review", accounts, nowMs: NOW });
    assert.equal(picked.role, "review");
    assert.equal(picked.instance, "antigravity");
    assert.equal(picked.model, "gemini-4-neon");
    assert.equal(picked.effort, "medium");
    assert.equal(picked.reviewMethod, "explicit review prompt");
  });

  it("falls back to no-limits or unauthenticated candidate only when it is the only option left", () => {
    const accounts = [
      account("claudeAgent", [], { limitsAvailable: false, limitsNotice: "no cache" }),
      account("antigravity", [], { authStatus: "unauthenticated", limitsAvailable: false }),
    ];
    const fallback = pickCandidate({ difficulty: 5, accounts, nowMs: NOW });
    assert.equal(fallback.instance, "claudeAgent");
    assert.equal(fallback.fallback, true);
    assert.equal(fallback.pace, null);
  });
});

describe("usage pick: load tie-break window and active thread counts", () => {
  const halfWeek = isoIn(3.5 * DAY_MS);
  const soon5h = isoIn(2 * HOUR_MS);

  it("countWorkingThreads counts running, starting and queued per instance across all bots", () => {
    const counts = countWorkingThreads([
      { id: "t1", instanceId: "claudeAgent", status: "running" },
      { id: "t2", instanceId: "claudeAgent", status: "starting" },
      { id: "t3", instanceId: "claudeAgent", status: "queued" },
      { id: "t4", instanceId: "claudeAgent", status: "completed" },
      { id: "t5", instanceId: "claudeAgent", status: "idle" },
      { id: "t6", instanceId: "antigravity", status: "running" },
    ]);
    assert.deepEqual(counts, { claudeAgent: 3, antigravity: 1 });
  });

  it("breaks ties within the 7-point slack window by fewest running threads, then higher slack", () => {
    const accounts = [
      account("claudeAgent", [win("five_hour", 60, soon5h, { kind: "session" }), win("seven_day", 80, halfWeek)]), // +30% slack
      account("antigravity", [win("gemini-5h", 60, soon5h, { kind: "session" }), win("gemini-weekly", 74, halfWeek)]), // +24% slack (6pt gap)
    ];
    const picked = pickCandidate({ difficulty: 5, accounts, workingThreads: { claudeAgent: 3, antigravity: 1 }, nowMs: NOW });
    assert.equal(picked.instance, "antigravity");
    assert.equal(picked.tieBreak, "load");
    assert.equal(picked.workingThreads, 1);
    assert.match(picked.reason, /1 running/);
    assert.match(picked.reason, /3 running/);

    // Outside 7pt window (8pt gap): higher slack wins even with more load.
    const outsideAccounts = [
      account("claudeAgent", [win("five_hour", 60, soon5h, { kind: "session" }), win("seven_day", 80, halfWeek)]), // +30%
      account("antigravity", [win("gemini-5h", 60, soon5h, { kind: "session" }), win("gemini-weekly", 72, halfWeek)]), // +22%
    ];
    const outside = pickCandidate({ difficulty: 5, accounts: outsideAccounts, workingThreads: { claudeAgent: 5, antigravity: 0 }, nowMs: NOW });
    assert.equal(outside.instance, "claudeAgent");
    assert.equal(outside.tieBreak, undefined);
  });

  it("readWorkingThreads falls back to null when threads.list fails or is unsupported", async () => {
    assert.equal(await readWorkingThreads({ supports: () => false }), null);
    assert.equal(await readWorkingThreads({ supports: () => true, threads: { list: async () => { throw new Error("boom"); } } }), null);
  });
});

describe("usage pick: settings.json overrides and sanitization", () => {
  it("supports pick.floors, pick.tieWindowPercent, pick.difficulties and rejects unsafe override text and secret-shaped identifiers", () => {
    const cfg = resolvePickConfig({
      pick: {
        floors: { default: 12, long: 25, short: 5 },
        tieWindowPercent: 10,
        difficulties: {
          "5": [
            // Unsafe: newline in model, secret-shaped model/effort, email in reviewMethod -> all rejected!
            { instance: "claudeAgent", model: "opus\ninjected", effort: "xhigh", sessionWindowId: "five_hour", weeklyWindowId: "seven_day" },
            { instance: "claudeAgent", model: "whsec_abcdefghijklmnopqrstuvwxyz1234", effort: "xhigh", sessionWindowId: "five_hour", weeklyWindowId: "seven_day" },
            { instance: "codex", model: "gpt-6.2-sol", effort: "high", sessionWindowId: "primary", weeklyWindowId: "secondary", reviewMethod: "contact alex@example.com" },
            // Valid override entry:
            { instance: "codex", model: "gpt-6.2-sol", effort: "high", sessionWindowId: "primary", weeklyWindowId: "secondary" },
          ],
        },
        roles: {
          review: [
            { instance: "codex", model: "gpt-6.2-sol", sessionWindowId: "primary", weeklyWindowId: "secondary", reviewMethod: "email alex@example.com" },
          ],
        },
      },
    });
    assert.deepEqual(cfg.floors, { default: 12, long: 25, short: 5 });
    assert.equal(cfg.tieWindowPercent, 10);
    assert.equal(cfg.difficulties["5"].length, 1);
    assert.equal(cfg.difficulties["5"][0].instance, "codex");
    // All entries in review override were unsafe -> falls back cleanly to config/pick.json default!
    assert.equal(cfg.roles.review[0].reviewMethod, "Codex review skill");
    assert.equal(DEFAULT_TIE_WINDOW_PERCENT, 7);
  });
});

describe("usage pick: CLI pick, launch --model auto, next and batch", () => {
  it("pick CLI works with --difficulty 1-5 and --role review without --bot, and prints nothing secret", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "gd-pick-cli-"));
    const t3Dir = path.join(home, ".t3");
    const caches = path.join(t3Dir, "caches");
    const userdata = path.join(t3Dir, "userdata");
    mkdirSync(caches, { recursive: true });
    mkdirSync(userdata, { recursive: true });
    const fakeToken = `${"a".repeat(20)}.${"b".repeat(20)}`;
    const server = createServer((req, res) => {
      if (req.url === "/api/orchestration/shell") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          threads: [
            { id: "t1", providerInstanceId: "codex", status: "running", modelSelection: { model: "gpt-6.2-sol" } },
            { id: "t2", providerInstanceId: "codex", status: "queued", modelSelection: { model: "gpt-6.2-sol" } },
          ],
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address();
    writeFileSync(path.join(userdata, "server-runtime.json"), JSON.stringify({ port }));
    const gdHome = path.join(home, ".grokbot-dispatcher");
    mkdirSync(gdHome, { recursive: true });
    writeFileSync(path.join(gdHome, "t3-shared.token"), `${fakeToken}\n`);

    const reset2h = new Date(Date.now() + 2 * HOUR_MS).toISOString();
    const reset3d = new Date(Date.now() + 3.5 * DAY_MS).toISOString();
    writeFileSync(path.join(caches, "codex.json"), JSON.stringify({
      instanceId: "codex",
      driver: "codex",
      auth: { status: "authenticated", email: "alex@example.com" },
      usageLimits: { windows: [{ id: "primary", kind: "session", usedPercent: 20, resetsAt: reset2h }, { id: "secondary", kind: "weekly", usedPercent: 30, resetsAt: reset3d }] },
    }));
    writeFileSync(path.join(caches, "antigravity.json"), JSON.stringify({
      instanceId: "antigravity",
      driver: "antigravity",
      auth: { status: "authenticated", email: "alex-ag@example.com" },
      usageLimits: { windows: [{ id: "gemini-5h", kind: "session", usedPercent: 25, resetsAt: reset2h }, { id: "gemini-weekly", kind: "weekly", usedPercent: 34, resetsAt: reset3d }] },
    }));
    try {
      const out = await runCli(["pick", "--role", "review"], cliEnv(home));
      assert.equal(out.code, 0, out.stderr);
      assert.equal(out.json.ok, true);
      assert.equal(out.json.instance, "antigravity");
      assert.equal(out.json.model, "gemini-4-neon");
      assert.equal(out.json.effort, "medium");
      assert.equal(out.json.reviewMethod, "explicit review prompt");
      assert.equal(out.json.tieBreak, "load");
      assert.doesNotMatch(out.stdout, /example\.com/);
      assert.doesNotMatch(out.stdout, new RegExp(fakeToken.slice(0, 10)));

      const d3 = await runCli(["pick", "--difficulty", "3"], cliEnv(home));
      assert.equal(d3.code, 0, d3.stderr);
      assert.equal(d3.json.difficulty, 3);
      assert.equal(d3.json.instance, "antigravity");
      assert.equal(d3.json.effort, "medium");

      // Rejects --role opus (coding launches use --difficulty 1-5) and rejects both together.
      const badRole = await runCli(["pick", "--role", "opus"], cliEnv(home));
      assert.notEqual(badRole.code, 0);
      assert.match(badRole.json.error, /--difficulty 1-5/);
      const both = await runCli(["pick", "--difficulty", "5", "--role", "review"], cliEnv(home));
      assert.notEqual(both.code, 0);
    } finally {
      server.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("launch --model auto --difficulty 5 picks instance, model and effort, and replays --key even if both candidates drop below floor", async () => {
    const calls = [];
    let claude5h = 80;
    let ag5h = 80;
    let claudeWeekly = 30;
    let agWeekly = 75;
    const halfWeek = isoIn(3.5 * DAY_MS);
    const soon5h = isoIn(2 * HOUR_MS);
    const fake = {
      name: "autopick",
      connect: async () => ({}),
      turns: {
        launchOptions: () => ({ required: ["project", "instance"] }),
        launch: async (_session, spec) => {
          calls.push(["launch", spec]);
          return {
            threadId: `th_${calls.length}`,
            resumed: false,
            attachments: [],
            projectId: spec.project,
            projectTitle: "App",
            workspaceStrategy: { type: "root" },
            branch: null,
            messageId: `msg_${calls.length}`,
          };
        },
        send: async () => ({}),
        landing: async () => ({}),
        wait: async () => ({}),
      },
      models: {
        validate: (_session, args) => {
          calls.push(["validate", args]);
          return { modelSelection: { instanceId: args.instanceId, model: args.model, ...(args.effort ? { effort: args.effort } : {}) }, warnings: [] };
        },
        instanceOf: async () => null,
        set: async () => ({}),
      },
      usage: {
        read: async () => ({
          accounts: [
            account("claudeAgent", [win("five_hour", claude5h, soon5h, { kind: "session" }), win("seven_day", claudeWeekly, halfWeek)]),
            account("antigravity", [win("gemini-5h", ag5h, soon5h, { kind: "session" }), win("gemini-weekly", agWeekly, halfWeek)]),
          ],
          bestCodex: null,
        }),
        wakeReader: () => ({ forWake: async () => ({}) }),
      },
      threads: {
        list: async () => [{ id: "t1", instanceId: "claudeAgent", status: "running" }],
        get: async () => null,
        snapshot: async () => ({}),
        resolveId: async (_s, id) => id,
        owns: () => false,
      },
    };
    const home = mkdtempSync(path.join(tmpdir(), "gd-launch-auto-"));
    const unregister = registerBackend(fake);
    try {
      await withHome(home, async () => {
        process.env[BACKEND_ENV] = "autopick";
        setBotName(BOT_ID, "CoreBot");

        const out = await launch(
          { values: { bot: BOT_ID, project: PROJECT_UUID, model: "auto", difficulty: "5", title: "Ship feature", prompt: "Do it.", key: "k-auto-1" }, flags: {}, lists: {} },
          "launch",
          { now: () => NOW },
        );
        assert.equal(out.ok, true);
        assert.equal(out.instance, "antigravity");
        assert.equal(out.instanceFrom, "auto");
        assert.equal(out.model, "gemini-4-neon");
        assert.equal(out.effort, "high");
        assert.equal(out.pick.difficulty, 5);
        assert.equal(botThreads(BOT_ID)[0].instanceId, "antigravity");

        // Even if BOTH candidates fall below the 15% floor after the launch, retrying with the same --key replays!
        claude5h = 5;
        ag5h = 5;
        const replayed = await launch(
          { values: { bot: BOT_ID, project: PROJECT_UUID, model: "auto", difficulty: "5", title: "Ship feature", prompt: "Do it.", key: "k-auto-1" }, flags: {}, lists: {} },
          "launch",
          { now: () => NOW },
        );
        assert.equal(replayed.replayed, true);
        assert.equal(replayed.threadId, out.threadId);
        assert.equal(replayed.instance, "antigravity");

        // Rejects missing --difficulty or --role on launch --model auto.
        await assert.rejects(
          launch({ values: { bot: BOT_ID, project: PROJECT_UUID, model: "auto", title: "No diff", prompt: "Do it." }, flags: {}, lists: {} }, "launch", { now: () => NOW }),
          /requires --difficulty/,
        );
        await assert.rejects(
          launch({ values: { bot: BOT_ID, project: PROJECT_UUID, model: "auto", role: "opus", title: "Old role", prompt: "Do it." }, flags: {}, lists: {} }, "launch", { now: () => NOW }),
          /uses --difficulty/,
        );
      });
    } finally {
      unregister();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("next --model auto --difficulty 4 checks auto-pick before settling on --branch and does not inherit instance", async () => {
    const order = [];
    const launches = [];
    const rec = {
      bot: BOT_ID,
      threadId: THREAD_ID,
      backend: "t3",
      projectId: PROJECT_UUID,
      instanceId: "claudeAgent",
      model: "opus",
      worktreePath: "/Users/me/dev/app-wt-1",
      branch: "feature/a",
      state: "active",
    };
    const deps = {
      resolveThread: async () => ({ threadId: THREAD_ID }),
      getThread: () => rec,
      selectedBackend: "t3",
      existsSync: () => true,
      organizeThread: async ({ action }) => {
        order.push(action);
        return { threadId: THREAD_ID, action };
      },
      launch: async (parsed, _cmd, launchDeps) => {
        order.push("launch");
        launches.push({ parsed, launchDeps });
        return { ok: true, threadId: OTHER_THREAD_ID, instance: "antigravity", instanceFrom: "auto", model: "gemini-4-neon", effort: "medium", reason: "picked" };
      },
      pickAuto: async () => ({ difficulty: 4, instance: "antigravity", model: "gemini-4-neon", effort: "medium", reason: "prepicked" }),
    };

    // Usage read failure on --branch must NOT settle the finished thread.
    await assert.rejects(
      next(
        { values: { bot: BOT_ID, thread: THREAD_ID, branch: "feature/b", model: "auto", difficulty: "4", title: "Next", prompt: "Go." }, flags: {}, lists: {} },
        "next",
        { ...deps, pickAuto: async () => { throw new Error("usage unavailable"); } },
      ),
      /usage unavailable/,
    );
    assert.deepEqual(order, []);

    // Stale model validation failure on --branch must NOT settle the finished thread.
    await assert.rejects(
      next(
        { values: { bot: BOT_ID, thread: THREAD_ID, branch: "feature/b", model: "auto", difficulty: "4", title: "Next", prompt: "Go." }, flags: {}, lists: {} },
        "next",
        { ...deps, validateModel: async () => { throw new Error("unknown model"); } },
      ),
      /unknown model/,
    );
    assert.deepEqual(order, []);

    // When launch returns { held: true }, next must NOT settle the finished thread while its successor is queued.
    const heldOut = await next(
      { values: { bot: BOT_ID, thread: THREAD_ID, model: "auto", difficulty: "4", title: "Next", prompt: "Go." }, flags: {}, lists: {} },
      "next",
      { ...deps, launch: async () => ({ ok: true, held: true, holdId: "hold_1", reason: "Held", blockedBy: [], expectedStartAt: null }) },
    );
    assert.equal(heldOut.held, true);
    assert.equal(heldOut.settledThreadId, null);
    assert.deepEqual(order, []);

    // Replaying a held --key on --branch <new> must NOT settle the previous thread either.
    const heldReplay = await next(
      { values: { bot: BOT_ID, thread: THREAD_ID, branch: "feature/b", key: "k-held-1", model: "auto", difficulty: "4", title: "Next", prompt: "Go." }, flags: {}, lists: {} },
      "next",
      {
        ...deps,
        readKey: () => ({ status: "done", result: { ok: true, held: true, holdId: "hold_1" } }),
        launch: async () => ({ ok: true, held: true, replayed: true, holdId: "hold_1" }),
      },
    );
    assert.equal(heldReplay.held, true);
    assert.equal(heldReplay.settledThreadId, null);
    assert.deepEqual(order, []);

    // Explicit model below floor on --branch <new> must NOT settle the previous thread before holding.
    const heldExplicitNext = await next(
      { values: { bot: BOT_ID, thread: THREAD_ID, branch: "feature/b", model: "opus", title: "Next", prompt: "Go." }, flags: {}, lists: {} },
      "next",
      {
        ...deps,
        checkExplicitFloor: async () => ({ ok: false }),
        launch: async () => ({ ok: true, held: true, holdId: "hold_2" }),
      },
    );
    assert.equal(heldExplicitNext.held, true);
    assert.equal(heldExplicitNext.settledThreadId, null);
    assert.deepEqual(order, []);

    // Succeeds and passes prepicked into launch.
    const out = await next(
      { values: { bot: BOT_ID, thread: THREAD_ID, branch: "feature/b", model: "auto", difficulty: "4", title: "Next", prompt: "Go." }, flags: {}, lists: {} },
      "next",
      deps,
    );
    assert.equal(out.instance, "antigravity");
    assert.equal(out.effort, "medium");
    assert.equal(launches[0].parsed.values.instance, undefined);
    assert.equal(launches[0].launchDeps.prepicked.effort, "medium");
  });

  it("batch passes launch --model auto --difficulty 3 flags through cleanly", async () => {
    const seen = [];
    const out = await batch(
      { values: { bot: BOT_ID }, flags: {} },
      "batch",
      {
        input: `launch --project ${PROJECT_UUID} --model auto --difficulty 3 --short --title "Quick fix" --prompt "Fix it."\n`,
        preloadCommands: async () => ({}),
        runCommand: async (parsed) => {
          seen.push(parsed);
          return { ok: true, instance: "codex", model: "gpt-6.2-sol", effort: "medium" };
        },
      },
    );
    assert.equal(out.ok, true);
    assert.equal(seen[0].values.model, "auto");
    assert.equal(seen[0].values.difficulty, "3");
    assert.equal(seen[0].flags.short, true);
  });

  it("pick command module works directly with injected readUsage and readWorkingThreads", async () => {
    const out = await pickCmd(
      { values: { difficulty: "4" }, flags: {} },
      "pick",
      {
        now: () => NOW,
        readUsage: async () => ({
          accounts: [
            account("claudeAgent", [win("five_hour", 50, isoIn(2 * HOUR_MS), { kind: "session" }), win("seven_day", 90, isoIn(3.5 * DAY_MS))]),
          ],
        }),
        readWorkingThreads: async () => ({ claudeAgent: 1 }),
      },
    );
    assert.equal(out.ok, true);
    assert.equal(out.difficulty, 4);
    assert.equal(out.instance, "claudeAgent");
    assert.equal(out.model, "opus");
    assert.equal(out.effort, "high");
  });
});
