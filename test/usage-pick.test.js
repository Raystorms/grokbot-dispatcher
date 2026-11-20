// Over 400 lines: covers pace math, session floors, load tie-breaking, settings overrides, CLI `pick`, `launch --model auto`, `next` and `batch`.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  computeWeeklyPace,
  countWorkingThreads,
  DEFAULT_PICK_FLOORS,
  DEFAULT_PICK_ROLES,
  DEFAULT_TIE_WINDOW_PERCENT,
  DEFAULT_WEEKLY_WINDOW_MS,
  pickCandidate,
  readWorkingThreads,
  resolvePickConfig,
} from "../lib/usage/pick.js";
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
  return { id, label: extra.label ?? id, kind: extra.kind ?? "weekly", usedPercent: 100 - remainingPercent, remainingPercent, ...(resetsAt !== undefined ? { resetsAt } : {}) };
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

  it("falls back to usedPercent when remainingPercent is omitted", () => {
    const p = computeWeeklyPace({ id: "secondary", usedPercent: 35, resetsAt: isoIn(3.5 * DAY_MS) }, { nowMs: NOW });
    assert.deepEqual([p.weeklyLeft, p.expectedLeft, p.slack], [65, 50, 15]);
  });
});

describe("usage pick: session floors, candidates, window ids and fallbacks", () => {
  const halfWeek = isoIn(3.5 * DAY_MS);
  const soon5h = isoIn(2 * HOUR_MS);

  it("applies default (15%), --long (20%), --short (10%) and --min-session override", () => {
    const accounts = [
      account("claudeAgent", [win("five_hour", 14, soon5h, { kind: "session" }), win("seven_day", 90, halfWeek)]),
      account("antigravity", [win("gemini-5h", 25, soon5h, { kind: "session" }), win("gemini-weekly", 50, halfWeek)]),
    ];
    // Default floor 15%: Claude at 14% is dropped, Antigravity wins despite lower slack.
    const def = pickCandidate({ role: "opus", accounts, nowMs: NOW });
    assert.equal(def.instance, "antigravity");
    assert.equal(def.model, "gemini-4-neon");
    assert.equal(def.floor, DEFAULT_PICK_FLOORS.default);
    assert.equal(def.dropped.length, 1);
    assert.match(def.dropped[0].reason, /14% below 15% floor/);

    // --short lowers floor to 10%: Claude at 14% passes and wins on +40% slack.
    const shortPick = pickCandidate({ role: "opus", accounts, short: true, nowMs: NOW });
    assert.equal(shortPick.instance, "claudeAgent");
    assert.equal(shortPick.model, "opus");
    assert.equal(shortPick.floor, DEFAULT_PICK_FLOORS.short);

    // --long raises floor to 20%: both 19% Claude and 14% fail, 20% passes boundary.
    const boundary = [
      account("claudeAgent", [win("five_hour", 19, soon5h, { kind: "session" }), win("seven_day", 95, halfWeek)]),
      account("antigravity", [win("gemini-5h", 20, soon5h, { kind: "session" }), win("gemini-weekly", 50, halfWeek)]),
    ];
    const longPick = pickCandidate({ role: "opus", accounts: boundary, long: true, nowMs: NOW });
    assert.equal(longPick.instance, "antigravity");
    assert.equal(longPick.floor, DEFAULT_PICK_FLOORS.long);

    // --min-session overrides --long and --short (accepts trailing %).
    const override = pickCandidate({ role: "opus", accounts, long: true, minSession: "12%", nowMs: NOW });
    assert.equal(override.instance, "claudeAgent");
    assert.equal(override.floor, 12);

    // Rejects mutually exclusive --long --short and bad --min-session.
    assert.throws(() => pickCandidate({ role: "opus", accounts, long: true, short: true, nowMs: NOW }), /only one of --long or --short/);
    assert.throws(() => pickCandidate({ role: "opus", accounts, minSession: "105", nowMs: NOW }), /Invalid --min-session/);
  });

  it("drops nothing for an expired 5-hour session window and fails with no-eligible-candidate if all are below floor", () => {
    const expiredSession = [
      account("claudeAgent", [win("five_hour", 2, isoIn(-1000), { kind: "session" }), win("seven_day", 80, halfWeek)]),
      account("antigravity", [win("gemini-5h", 50, soon5h, { kind: "session" }), win("gemini-weekly", 50, halfWeek)]),
    ];
    const picked = pickCandidate({ role: "opus", accounts: expiredSession, nowMs: NOW });
    assert.equal(picked.instance, "claudeAgent");
    assert.equal(picked.pace.sessionExpired, true);

    const allLow = [
      account("claudeAgent", [win("five_hour", 5, soon5h, { kind: "session" }), win("seven_day", 90, halfWeek)]),
      account("antigravity", [win("gemini-5h", 8, soon5h, { kind: "session" }), win("gemini-weekly", 90, halfWeek)]),
    ];
    assert.throws(
      () => pickCandidate({ role: "opus", accounts: allLow, nowMs: NOW }),
      (e) => e.code === "no-eligible-candidate" && e.details?.dropped?.length === 2,
    );
  });

  it("opus excludes Antigravity claude-opus-5-5; sonnet ranks Claude, Gemini Hydrogen and Antigravity claude-sonnet-5-5 by slack", () => {
    assert.deepEqual(
      DEFAULT_PICK_ROLES.opus.map((c) => `${c.instance}/${c.model}`),
      ["claudeAgent/opus", "antigravity/gemini-4-neon"],
    );
    assert.deepEqual(
      DEFAULT_PICK_ROLES.sonnet.map((c) => `${c.instance}/${c.model}`),
      ["claudeAgent/sonnet", "antigravity/gemini-4-hydrogen", "antigravity/claude-sonnet-5-5"],
    );

    const accounts = [
      account("claudeAgent", [win("five_hour", 80, soon5h, { kind: "session" }), win("seven_day", 40, halfWeek)]),
      account("antigravity", [
        // Deliberately misleading labels to verify matching is strictly by window id, not label!
        win("gemini-5h", 80, soon5h, { kind: "session", label: "Claude & GPT · 5-hour" }),
        win("gemini-weekly", 55, halfWeek, { label: "Claude & GPT · Weekly" }),
        win("3p-5h", 80, soon5h, { kind: "session", label: "Gemini · 5-hour" }),
        win("3p-weekly", 85, halfWeek, { label: "Gemini · Weekly" }),
      ]),
    ];
    // Without --short, sonnet still picks Antigravity claude-sonnet-5-5 on +35% slack (from 3p-weekly).
    const sonnet = pickCandidate({ role: "sonnet", accounts, nowMs: NOW });
    assert.equal(sonnet.instance, "antigravity");
    assert.equal(sonnet.model, "claude-sonnet-5-5");
    assert.equal(sonnet.pace.weeklyWindowId, "3p-weekly");
    assert.equal(sonnet.pace.slack, 35);
    assert.equal(sonnet.runnerUp.model, "gemini-4-hydrogen");

    // Opus does NOT have Antigravity claude-opus-5-5 even with --short; gemini-weekly (+5%) beats Claude (-10%).
    const opus = pickCandidate({ role: "opus", accounts, short: true, nowMs: NOW });
    assert.equal(opus.instance, "antigravity");
    assert.equal(opus.model, "gemini-4-neon");
    assert.equal(opus.pace.weeklyWindowId, "gemini-weekly");
    assert.equal(opus.pace.slack, 5);
  });

  it("review includes reviewMethod and effort for Neon, and respects tie-break priority Codex -> Neon -> Claude", () => {
    const fresh = [
      account("codex", [win("primary", 80, soon5h, { kind: "session" }), win("secondary", 50, halfWeek)]),
      account("antigravity", [win("gemini-5h", 80, soon5h, { kind: "session" }), win("gemini-weekly", 50, halfWeek)]),
      account("claudeAgent", [win("five_hour", 80, soon5h, { kind: "session" }), win("seven_day", 50, halfWeek)]),
    ];
    const tie = pickCandidate({ role: "review", accounts: fresh, nowMs: NOW });
    assert.equal(tie.instance, "codex");
    assert.equal(tie.model, "gpt-6.2-sol");
    assert.equal(tie.effort, undefined);
    assert.equal(tie.reviewMethod, "Codex review skill");
    assert.equal(tie.runnerUp.instance, "antigravity");
    assert.equal(tie.runnerUp.effort, "medium");
    assert.equal(tie.runnerUp.reviewMethod, "explicit review prompt");

    // Neon ahead on slack -> picks Neon with effort: medium and explicit review prompt.
    const neonAhead = [
      account("codex", [win("primary", 80, soon5h, { kind: "session" }), win("secondary", 30, halfWeek)]),
      account("antigravity", [win("gemini-5h", 80, soon5h, { kind: "session" }), win("gemini-weekly", 75, halfWeek)]),
      account("claudeAgent", [win("five_hour", 80, soon5h, { kind: "session" }), win("seven_day", 40, halfWeek)]),
    ];
    const neon = pickCandidate({ role: "review", accounts: neonAhead, nowMs: NOW });
    assert.equal(neon.instance, "antigravity");
    assert.equal(neon.model, "gemini-4-neon");
    assert.equal(neon.effort, "medium");
    assert.equal(neon.reviewMethod, "explicit review prompt");
    assert.equal(neon.runnerUp.instance, "claudeAgent");
    assert.equal(neon.runnerUp.reviewMethod, "/code-review");
  });

  it("drops unauthenticated and no-limits accounts unless they are the only option left", () => {
    const mixed = [
      account("claudeAgent", [win("five_hour", 90, soon5h, { kind: "session" }), win("seven_day", 95, halfWeek)], { authStatus: "unauthenticated" }),
      account("antigravity", [win("gemini-5h", 60, soon5h, { kind: "session" }), win("gemini-weekly", 50, halfWeek)]),
    ];
    const picked = pickCandidate({ role: "opus", accounts: mixed, nowMs: NOW });
    assert.equal(picked.instance, "antigravity");
    assert.ok(picked.dropped.some((d) => d.instance === "claudeAgent" && /unauthenticated/.test(d.reason)));

    // Only option left (Antigravity below floor, Claude has no limits): falls back to Claude.
    const onlyFallback = [
      account("claudeAgent", [], { limitsAvailable: false, limitsNotice: "probeFailed" }),
      account("antigravity", [win("gemini-5h", 5, soon5h, { kind: "session" }), win("gemini-weekly", 90, halfWeek)]),
    ];
    const fb = pickCandidate({ role: "opus", accounts: onlyFallback, nowMs: NOW });
    assert.equal(fb.instance, "claudeAgent");
    assert.equal(fb.fallback, true);
    assert.equal(fb.pace, null);
    assert.match(fb.reason, /fallback: no limits data/);
  });

  it("supports settings.json overrides for floors, tieWindowPercent and roles", () => {
    const settings = {
      pick: {
        floors: { default: 30, short: 5 },
        tieWindowPercent: 12,
        roles: {
          custom: [
            { instance: "codex", model: "gpt-6.2-sol", sessionWindowId: "primary", weeklyWindowId: "secondary" },
          ],
        },
      },
    };
    const cfg = resolvePickConfig(settings);
    assert.deepEqual(cfg.floors, { default: 30, long: DEFAULT_PICK_FLOORS.long, short: 5 });
    assert.equal(cfg.tieWindowPercent, 12);
    assert.equal(cfg.roles.custom[0].instance, "codex");
    // Unchanged roles remain at defaults.
    assert.equal(cfg.roles.opus.length, DEFAULT_PICK_ROLES.opus.length);
  });
});

describe("usage pick: tie-break by active thread load", () => {
  const halfWeek = isoIn(3.5 * DAY_MS);
  const soon5h = isoIn(2 * HOUR_MS);

  it("countWorkingThreads counts running, starting and queued across all bots and ignores idle/completed/waiting", () => {
    const counts = countWorkingThreads([
      { id: "t1", instanceId: "claudeAgent", status: "running" },
      { id: "t2", instanceId: "claudeAgent", status: "starting" },
      { id: "t3", instanceId: "claudeAgent", status: "queued" },
      { id: "t4", instanceId: "claudeAgent", status: "completed" },
      { id: "t5", instanceId: "claudeAgent", status: "idle" },
      { id: "t6", instanceId: "claudeAgent", status: "waiting" },
      { id: "t7", instanceId: "antigravity", status: "running" },
      { id: "t8", instanceId: "codex", status: "failed" },
    ]);
    assert.deepEqual(counts, { claudeAgent: 3, antigravity: 1 });
  });

  it("within the 7% tie window (inclusive), picks the provider with fewest working threads and reports counts in reason", () => {
    // Claude slack = +20%, Antigravity slack = +13% (exact 7pp boundary!).
    const accounts = [
      account("claudeAgent", [win("five_hour", 80, soon5h, { kind: "session" }), win("seven_day", 70, halfWeek)]),
      account("antigravity", [win("gemini-5h", 80, soon5h, { kind: "session" }), win("gemini-weekly", 63, halfWeek)]),
    ];
    const threads = [
      { id: "t1", instanceId: "claudeAgent", status: "running" },
      { id: "t2", instanceId: "claudeAgent", status: "queued" },
      { id: "t3", instanceId: "antigravity", status: "completed" },
    ];
    const picked = pickCandidate({ role: "opus", accounts, threads, nowMs: NOW });
    assert.equal(DEFAULT_TIE_WINDOW_PERCENT, 7);
    assert.equal(picked.instance, "antigravity");
    assert.equal(picked.model, "gemini-4-neon");
    assert.equal(picked.tieBreak, "load");
    assert.equal(picked.workingThreads, 0);
    assert.equal(picked.runnerUp.instance, "claudeAgent");
    assert.equal(picked.runnerUp.workingThreads, 2);
    assert.match(picked.reason, /0 running/);
    assert.match(picked.reason, /2 running/);
    assert.match(picked.reason, /tie-break by load within 7% window/);
  });

  it("outside the 7% tie window, higher slack still wins despite more running threads", () => {
    // Claude slack = +20%, Antigravity slack = +12% (8pp diff > 7pp).
    const accounts = [
      account("claudeAgent", [win("five_hour", 80, soon5h, { kind: "session" }), win("seven_day", 70, halfWeek)]),
      account("antigravity", [win("gemini-5h", 80, soon5h, { kind: "session" }), win("gemini-weekly", 62, halfWeek)]),
    ];
    const picked = pickCandidate({
      role: "opus",
      accounts,
      workingThreads: { claudeAgent: 4, antigravity: 0 },
      nowMs: NOW,
    });
    assert.equal(picked.instance, "claudeAgent");
    assert.equal(picked.tieBreak, undefined);
    assert.equal(picked.workingThreads, 4);
    assert.match(picked.reason, /4 running/);
    assert.match(picked.reason, /0 running/);
  });

  it("when thread counts are tied inside the tie window, higher slack wins", () => {
    // Claude slack = +18%, Antigravity slack = +14% (4pp diff <= 7pp), both have 2 running.
    const accounts = [
      account("claudeAgent", [win("five_hour", 80, soon5h, { kind: "session" }), win("seven_day", 68, halfWeek)]),
      account("antigravity", [win("gemini-5h", 80, soon5h, { kind: "session" }), win("gemini-weekly", 64, halfWeek)]),
    ];
    const picked = pickCandidate({
      role: "opus",
      accounts,
      workingThreads: { claudeAgent: 2, antigravity: 2 },
      nowMs: NOW,
    });
    assert.equal(picked.instance, "claudeAgent");
    assert.equal(picked.tieBreak, undefined);
    assert.equal(picked.workingThreads, 2);
    assert.match(picked.reason, /2 running/);
  });

  it("respects configurable pick.tieWindowPercent in settings.json", () => {
    // 10pp gap: outside default 7%, inside configured 12%.
    const accounts = [
      account("claudeAgent", [win("five_hour", 80, soon5h, { kind: "session" }), win("seven_day", 70, halfWeek)]),
      account("antigravity", [win("gemini-5h", 80, soon5h, { kind: "session" }), win("gemini-weekly", 60, halfWeek)]),
    ];
    const wide = pickCandidate({
      role: "opus",
      accounts,
      workingThreads: { claudeAgent: 3, antigravity: 0 },
      settings: { pick: { tieWindowPercent: 12 } },
      nowMs: NOW,
    });
    assert.equal(wide.instance, "antigravity");
    assert.equal(wide.tieBreak, "load");

    // 0 disables near-tie window (5pp gap -> higher slack wins).
    const zero = pickCandidate({
      role: "opus",
      accounts: [
        account("claudeAgent", [win("five_hour", 80, soon5h, { kind: "session" }), win("seven_day", 70, halfWeek)]),
        account("antigravity", [win("gemini-5h", 80, soon5h, { kind: "session" }), win("gemini-weekly", 65, halfWeek)]),
      ],
      workingThreads: { claudeAgent: 3, antigravity: 0 },
      settings: { pick: { tieWindowPercent: 0 } },
      nowMs: NOW,
    });
    assert.equal(zero.instance, "claudeAgent");
  });

  it("readWorkingThreads degrades cleanly to null if threads.list fails or is unsupported", async () => {
    assert.equal(await readWorkingThreads({ supports: () => false }), null);
    assert.equal(await readWorkingThreads({ supports: () => true, threads: { list: async () => { throw new Error("down"); } } }), null);
  });
});

describe("CLI pick, launch --model auto, next and batch", () => {
  it("pick --role review works from a thread shell without --bot, prints no secrets/emails, and reads live thread load from T3", async () => {
    const shell = {
      projects: [],
      threads: [
        { id: "thread:p:1", title: "Bot A · work", projectId: "p", status: "running", providerInstanceId: "codex" },
        { id: "thread:p:2", title: "Bot B · work", projectId: "p", status: "starting", providerInstanceId: "codex" },
        { id: "thread:p:3", title: "Bot A · done", projectId: "p", status: "completed", providerInstanceId: "antigravity" },
      ],
      archivedThreads: [],
    };
    const server = createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/orchestration/shell") return res.end(JSON.stringify(shell));
      res.statusCode = 404;
      res.end("{}");
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const home = mkdtempSync(path.join(tmpdir(), "gd-pick-cli-"));
    const caches = path.join(home, ".t3", "caches");
    const userdata = path.join(home, ".t3", "userdata");
    const data = path.join(home, ".grokbot-dispatcher");
    for (const d of [caches, userdata, data]) mkdirSync(d, { recursive: true });
    const fakeToken = `${"a".repeat(20)}.${"b".repeat(20)}`;
    writeFileSync(path.join(userdata, "server-runtime.json"), JSON.stringify({ port: server.address().port }));
    writeFileSync(path.join(data, "t3-shared.token"), `${fakeToken}\n`);

    const reset3d = new Date(Date.now() + 3.5 * DAY_MS).toISOString();
    const reset2h = new Date(Date.now() + 2 * HOUR_MS).toISOString();
    // Codex slack ~+20% (2 running), Antigravity slack ~+16% (0 running, within 7pp!) -> Antigravity Neon wins on load.
    writeFileSync(path.join(caches, "codex.json"), JSON.stringify({
      instanceId: "codex",
      driver: "codex",
      auth: { status: "authenticated", email: "alex@example.com" },
      usageLimits: {
        windows: [
          { id: "primary", kind: "session", usedPercent: 20, resetsAt: reset2h },
          { id: "secondary", kind: "weekly", usedPercent: 30, resetsAt: reset3d },
        ],
      },
    }));
    writeFileSync(path.join(caches, "antigravity.json"), JSON.stringify({
      instanceId: "antigravity",
      driver: "antigravity",
      auth: { status: "authenticated", email: "alex-ag@example.com" },
      usageLimits: {
        windows: [
          { id: "gemini-5h", kind: "session", usedPercent: 25, resetsAt: reset2h },
          { id: "gemini-weekly", kind: "weekly", usedPercent: 34, resetsAt: reset3d },
        ],
      },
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
      assert.equal(out.json.workingThreads, 0);
      assert.equal(out.json.runnerUp.instance, "codex");
      assert.equal(out.json.runnerUp.workingThreads, 2);
      assert.doesNotMatch(out.stdout, /example\.com/);
      assert.doesNotMatch(out.stdout, new RegExp(fakeToken.slice(0, 10)));
    } finally {
      server.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("launch --model auto --role opus picks instance and model, returns reason, respects explicit --instance/--model, and replays --key", async () => {
    const calls = [];
    let claudeWeekly = 30; // -20% slack at half-week
    let agWeekly = 75; // +25% slack at half-week -> Antigravity wins initially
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
          return { modelSelection: { instanceId: args.instanceId, model: args.model }, warnings: [] };
        },
        instanceOf: async () => null,
        set: async () => ({}),
      },
      usage: {
        read: async () => ({
          accounts: [
            account("claudeAgent", [win("five_hour", 80, soon5h, { kind: "session" }), win("seven_day", claudeWeekly, halfWeek)]),
            account("antigravity", [win("gemini-5h", 80, soon5h, { kind: "session" }), win("gemini-weekly", agWeekly, halfWeek)]),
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

        // Auto pick with --instance left off: Antigravity wins (+25% slack vs -20%).
        const out = await launch(
          { values: { bot: BOT_ID, project: PROJECT_UUID, model: "auto", role: "opus", title: "Ship feature", prompt: "Do it.", key: "k-auto-1" }, flags: {}, lists: {} },
          "launch",
          { now: () => NOW },
        );
        assert.equal(out.ok, true);
        assert.equal(out.instance, "antigravity");
        assert.equal(out.instanceFrom, "auto");
        assert.equal(out.model, "gemini-4-neon");
        assert.match(out.reason, /antigravity\/gemini-4-neon/);
        assert.match(out.reason, /0 running/);
        assert.equal(out.pick.runnerUp.instance, "claudeAgent");
        assert.equal(botThreads(BOT_ID)[0].instanceId, "antigravity");
        assert.equal(botThreads(BOT_ID)[0].model, "gemini-4-neon");

        // Even if usage shifts so Claude would now win, retrying with the same --key replays the first launch.
        claudeWeekly = 95;
        agWeekly = 30;
        const replayed = await launch(
          { values: { bot: BOT_ID, project: PROJECT_UUID, model: "auto", role: "opus", title: "Ship feature", prompt: "Do it.", key: "k-auto-1" }, flags: {}, lists: {} },
          "launch",
          { now: () => NOW },
        );
        assert.equal(replayed.replayed, true);
        assert.equal(replayed.threadId, out.threadId);
        assert.equal(replayed.instance, "antigravity");

        // Explicit --instance wins even with --model auto (now Antigravity even though Claude has more slack).
        const pinned = await launch(
          { values: { bot: BOT_ID, project: PROJECT_UUID, instance: "antigravity", model: "auto", role: "opus", title: "Pinned", prompt: "Do it." }, flags: {}, lists: {} },
          "launch",
          { now: () => NOW },
        );
        assert.equal(pinned.instance, "antigravity");
        assert.equal(pinned.instanceFrom, undefined);
        assert.equal(pinned.model, "gemini-4-neon");

        // Explicit --model still wins (no pick output added).
        const explicit = await launch(
          { values: { bot: BOT_ID, project: PROJECT_UUID, instance: "claudeAgent", model: "claude-opus-5-5", title: "Explicit", prompt: "Do it." }, flags: {}, lists: {} },
          "launch",
          { now: () => NOW },
        );
        assert.equal(explicit.pick, undefined);
        assert.equal(explicit.reason, undefined);

        // Missing --role or --role review rejected cleanly.
        await assert.rejects(
          launch({ values: { bot: BOT_ID, project: PROJECT_UUID, model: "auto", title: "No role", prompt: "Do it." }, flags: {}, lists: {} }, "launch", { now: () => NOW }),
          /requires --role/,
        );
        await assert.rejects(
          launch({ values: { bot: BOT_ID, project: PROJECT_UUID, model: "auto", role: "review", title: "Rev", prompt: "Do it." }, flags: {}, lists: {} }, "launch", { now: () => NOW }),
          /does not take --role review/,
        );
      });
    } finally {
      unregister();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("next --model auto --role opus does not inherit finished thread's instance, and rejects bad flags before settling", async () => {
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
      launch: async (parsed) => {
        order.push("launch");
        launches.push(parsed);
        return { ok: true, threadId: OTHER_THREAD_ID, instance: "antigravity", instanceFrom: "auto", model: "gemini-4-neon", reason: "picked" };
      },
    };
    // Bad --role on --branch must NOT settle the finished thread.
    await assert.rejects(
      next({ values: { bot: BOT_ID, thread: THREAD_ID, branch: "feature/b", model: "auto", title: "Next", prompt: "Go." }, flags: {}, lists: {} }, "next", deps),
      /requires --role/,
    );
    assert.deepEqual(order, []);

    // With --model auto --role opus and no --instance: rec.instanceId is NOT copied into launch.
    const out = await next(
      { values: { bot: BOT_ID, thread: THREAD_ID, model: "auto", role: "opus", title: "Next", prompt: "Go." }, flags: { short: true }, lists: {} },
      "next",
      deps,
    );
    assert.equal(launches[0].values.instance, undefined);
    assert.equal(launches[0].values.model, "auto");
    assert.equal(launches[0].values.role, "opus");
    assert.equal(launches[0].flags.short, true);
    assert.equal(out.instance, "antigravity");
    assert.equal(out.model, "gemini-4-neon");
    assert.equal(out.reason, "picked");

    // Explicit --instance on next still wins.
    await next(
      { values: { bot: BOT_ID, thread: THREAD_ID, instance: "claudeAgent", model: "auto", role: "opus", title: "Next 2", prompt: "Go." }, flags: {}, lists: {} },
      "next",
      deps,
    );
    assert.equal(launches[1].values.instance, "claudeAgent");
  });

  it("batch parses and runs pick and launch --model auto --role ... steps", async () => {
    const ran = [];
    const out = await batch(
      { values: { bot: BOT_ID }, flags: {} },
      "batch",
      {
        input: [
          "pick --role review --short",
          "launch --project proj_1 --model auto --role sonnet --long --title 'Fix' --prompt 'Do it.'",
        ].join("\n"),
        runCommand: async (parsed) => {
          ran.push({ cmd: parsed.positional[0], values: parsed.values, flags: parsed.flags });
          return { ok: true };
        },
      },
    );
    assert.equal(out.ok, true);
    assert.deepEqual(ran, [
      { cmd: "pick", values: { bot: BOT_ID, role: "review" }, flags: { short: true } },
      { cmd: "launch", values: { bot: BOT_ID, project: "proj_1", model: "auto", role: "sonnet", title: "Fix", prompt: "Do it." }, flags: { long: true } },
    ]);
  });

  it("pick command module validates flags before reading usage", async () => {
    let readCalled = false;
    await assert.rejects(
      pickCmd({ values: {}, flags: {} }, "pick", { readUsage: async () => { readCalled = true; return { accounts: [] }; } }),
      /pick requires --role/,
    );
    assert.equal(readCalled, false);
  });
});
