import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { checkExplicitLaunchFloor } from "../lib/usage/launch-gate.js";
import {
  enqueueHeldLaunch,
  readHeldLaunches,
} from "../lib/state/held-launch-store.js";
import {
  createHeldLaunchWatch,
  heldLaunchCommandKey,
  parsedForHeld,
  spawnHeldLaunch,
} from "../lib/watcher/held-launch-watch.js";
import { writeFileSync } from "node:fs";
import { HELD_LAUNCH_STATUS } from "../lib/wake/statuses.js";
import { BACKEND_ENV, registerBackend } from "../lib/backend/index.js";
import { run as launch } from "../lib/cli/commands/launch.js";
import { setBotName } from "../lib/state/bots.js";
import { withHome } from "./cli-env.js";
import { parsePauseAt } from "../lib/usage/pause/policy.js";
import { launchNoPause } from "../lib/cli/thread-pause.js";
import { BOT_ID, OTHER_THREAD_ID, PROJECT_UUID, THREAD_ID } from "./fixtures.js";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const NOW = Date.parse("2026-11-20T12:00:00.000Z");
const isoIn = (ms) => new Date(NOW + ms).toISOString();

function win(id, remainingPercent, resetsAt, extra = {}) {
  return {
    id,
    label: extra.label ?? id,
    kind: extra.kind ?? "session",
    usedPercent: extra.usedPercent ?? 100 - remainingPercent,
    remainingPercent,
    ...(resetsAt !== undefined ? { resetsAt } : {}),
  };
}

function account(instanceId, windows) {
  return {
    instanceId,
    driver: instanceId,
    authStatus: "authenticated",
    limitsAvailable: true,
    windows,
  };
}

describe("pre-launch floor check and held launches", () => {
  it("checkExplicitLaunchFloor checks only the model's mapped windows and unrounded usage", () => {
    const ag = account("antigravity", [
      win("gemini-5h", 40, isoIn(2 * HOUR_MS)),
      win("gemini-weekly", 60, isoIn(3 * DAY_MS), { kind: "weekly" }),
      win("3p-5h", 5, isoIn(1 * HOUR_MS)),
      win("3p-weekly", 50, isoIn(3 * DAY_MS), { kind: "weekly" }),
    ]);

    // Gemini model ignores low 3p-5h (5%).
    const geminiOk = checkExplicitLaunchFloor({
      accounts: [ag],
      instanceId: "antigravity",
      model: "gemini-4-neon",
      floor: 10,
      nowMs: NOW,
    });
    assert.equal(geminiOk.ok, true);

    // Antigravity Claude model IS blocked by 3p-5h (5% < 10%) and reports expectedStartAt = reset + 60s.
    const claudeBlocked = checkExplicitLaunchFloor({
      accounts: [ag],
      instanceId: "antigravity",
      model: "claude-sonnet-5-5",
      floor: 10,
      nowMs: NOW,
    });
    assert.equal(claudeBlocked.ok, false);
    assert.equal(claudeBlocked.blockedBy.length, 1);
    assert.equal(claudeBlocked.blockedBy[0].windowId, "3p-5h");
    assert.equal(claudeBlocked.blockedBy[0].floor, 10);
    assert.equal(claudeBlocked.expectedStartAt, isoIn(1 * HOUR_MS + 60_000));
    assert.match(claudeBlocked.reason, /Held: antigravity\/claude-sonnet-5-5/);
  });

  it("checkExplicitLaunchFloor holds each window to its own pause threshold: the 5-hour one (with --min-session) and the weekly one", () => {
    const claude = account("claudeAgent", [win("five_hour", 60, isoIn(2 * HOUR_MS)), win("seven_day", 5, isoIn(3 * DAY_MS), { kind: "weekly" })]);
    const check = (floor, minSession = null) => checkExplicitLaunchFloor({ accounts: [claude], instanceId: "claudeAgent", model: "opus", floor, minSession, nowMs: NOW });
    assert.equal(check({ session: 10, weekly: 2 }).ok, true, "weekly 5% is above the 2% weekly threshold");
    assert.equal(check(10).ok, false, "one number still applies to every window");
    const weekly = check({ session: 10, weekly: 6 });
    assert.deepEqual(weekly.blockedBy.map((b) => [b.windowId, b.floor]), [["seven_day", 6]]);
    assert.equal(check({ session: 10, weekly: null }).ok, true, "weekly off");
    const minSession = check({ session: null, weekly: 2 }, 70);
    assert.deepEqual(minSession.blockedBy.map((b) => [b.windowId, b.floor]), [["five_hour", 70]], "--min-session is the 5-hour window's only");
    assert.equal(check({ session: null, weekly: null }).ok, true);
  });

  it("replays a held launch's thresholds as <n>left, so one above 50 isn't refused", () => {
    const parsed = parsedForHeld({ id: "hold_1", bot: BOT_ID, title: "T", prompt: "P", launchArgs: { model: "opus", pauseAt: 70, pauseAtWeekly: null } });
    assert.equal(parsed.values["pause-at"], "70left");
    assert.equal(parsed.values["pause-at-weekly"], "off");
    assert.equal("pause-at-weekly" in parsedForHeld({ id: "hold_2", bot: BOT_ID, title: "T", prompt: "P", launchArgs: { pauseAt: 10 } }).values, false);
    // A weekly threshold above 50 (given as 60left) replays as 60left too, which the launch takes back as 60.
    const high = parsedForHeld({ id: "hold_3", bot: BOT_ID, title: "T", prompt: "P", launchArgs: { pauseAt: 10, pauseAtWeekly: 60 } });
    assert.deepEqual([high.values["pause-at"], high.values["pause-at-weekly"]], ["10left", "60left"]);
    assert.equal(parsePauseAt(high.values["pause-at-weekly"], "--pause-at-weekly"), 60);
    assert.equal(parsePauseAt(high.values["pause-at"]), 10);
  });

  it("replays a held launch forced but with --keep-pause, so a bare --force doesn't turn its pause off", () => {
    const parsed = parsedForHeld({ id: "hold_4", bot: BOT_ID, title: "T", prompt: "P", launchArgs: { model: "opus" } });
    assert.deepEqual([parsed.flags.force, parsed.flags["keep-pause"]], [true, true]);
    assert.equal(launchNoPause(parsed.values, parsed.flags), null, "the thresholds it was held with");
    // One held with --no-pause replays both off.
    const off = parsedForHeld({ id: "hold_5", bot: BOT_ID, title: "T", prompt: "P", launchArgs: { model: "opus", pauseAt: null, pauseAtWeekly: null } });
    assert.deepEqual([off.values["pause-at"], off.values["pause-at-weekly"], launchNoPause(off.values, off.flags)], ["off", "off", null]);
  });

  it("launch holds --model auto when all candidates are below floor, holds explicit model below floor, and --force starts anyway", async () => {
    const launchedSpecs = [];
    const resetClaude = isoIn(2 * HOUR_MS);
    const resetAg = isoIn(1 * HOUR_MS);
    const halfWeek = isoIn(3.5 * DAY_MS);
    const fake = {
      name: "holdtest",
      connect: async () => ({}),
      turns: {
        launchOptions: () => ({ required: ["project", "instance"] }),
        launch: async (_session, spec) => {
          launchedSpecs.push(spec);
          return {
            threadId: `th_${launchedSpecs.length}`,
            resumed: false,
            attachments: [],
            projectId: spec.project,
            projectTitle: "App",
            workspaceStrategy: { type: "root" },
            branch: null,
            messageId: `msg_${launchedSpecs.length}`,
          };
        },
        send: async () => ({}),
        landing: async () => ({}),
        wait: async () => ({}),
      },
      models: {
        validate: (_session, args) => ({
          modelSelection: { instanceId: args.instanceId, model: args.model, ...(args.effort ? { effort: args.effort } : {}) },
          warnings: [],
        }),
        instanceOf: async () => null,
        set: async () => ({}),
      },
      usage: {
        read: async () => ({
          accounts: [
            account("claudeAgent", [win("five_hour", 5, resetClaude), win("seven_day", 80, halfWeek, { kind: "weekly" })]),
            account("antigravity", [win("gemini-5h", 8, resetAg), win("gemini-weekly", 70, halfWeek, { kind: "weekly" })]),
          ],
        }),
        wakeReader: () => ({ forWake: async () => ({}) }),
      },
      threads: {
        list: async () => [],
        get: async () => null,
        snapshot: async () => ({}),
        resolveId: async (_s, id) => id,
        owns: () => false,
      },
    };

    const home = mkdtempSync(path.join(tmpdir(), "gd-hold-launch-"));
    const unregister = registerBackend(fake);
    try {
      await withHome(home, async () => {
        process.env[BACKEND_ENV] = "holdtest";
        setBotName(BOT_ID, "CoreBot");

        // 1. Auto-launch: both difficulty-5 candidates under 15% floor -> held (never silent).
        const heldAuto = await launch(
          { values: { bot: BOT_ID, project: PROJECT_UUID, model: "auto", difficulty: "5", title: "Big task", prompt: "Do it.", key: "k-hold-1" }, flags: {}, lists: {} },
          "launch",
          { now: () => NOW },
        );
        assert.equal(heldAuto.ok, true);
        assert.equal(heldAuto.held, true);
        assert.ok(heldAuto.holdId);
        assert.equal(heldAuto.blockedBy.length, 2);
        // Earliest reset is Antigravity (1h) + 60s margin.
        assert.equal(heldAuto.expectedStartAt, isoIn(1 * HOUR_MS + 60_000));
        assert.match(heldAuto.reason, /Held:/);
        assert.equal(launchedSpecs.length, 0, "no turn started while held");
        assert.ok(readHeldLaunches()[heldAuto.holdId]);

        // Retrying with same --key replays the held result without queueing a duplicate.
        const replayedHeld = await launch(
          { values: { bot: BOT_ID, project: PROJECT_UUID, model: "auto", difficulty: "5", title: "Big task", prompt: "Do it.", key: "k-hold-1" }, flags: {}, lists: {} },
          "launch",
          { now: () => NOW },
        );
        assert.equal(replayedHeld.replayed, true);
        assert.equal(replayedHeld.held, true);
        assert.equal(replayedHeld.holdId, heldAuto.holdId);

        // 2. Auto-launch with --force starts immediately anyway.
        const forcedAuto = await launch(
          { values: { bot: BOT_ID, project: PROJECT_UUID, model: "auto", difficulty: "5", title: "Urgent", prompt: "Do it." }, flags: { force: true }, lists: {} },
          "launch",
          { now: () => NOW },
        );
        assert.equal(forcedAuto.ok, true);
        assert.equal(forcedAuto.held, undefined);
        assert.equal(forcedAuto.pick.forced, true);
        assert.equal(launchedSpecs.length, 1);

        // 3. Explicit model launch under default 10% pause-at floor -> held.
        const heldExplicit = await launch(
          { values: { bot: BOT_ID, project: PROJECT_UUID, instance: "claudeAgent", model: "opus", title: "Explicit", prompt: "Do it." }, flags: {}, lists: {} },
          "launch",
          { now: () => NOW },
        );
        assert.equal(heldExplicit.ok, true);
        assert.equal(heldExplicit.held, true);
        assert.equal(heldExplicit.blockedBy[0].windowId, "five_hour");
        assert.equal(heldExplicit.expectedStartAt, isoIn(2 * HOUR_MS + 60_000));
        assert.equal(launchedSpecs.length, 1);

        // 4. Explicit model launch with --pause-at off bypasses floor check.
        const noPause = await launch(
          { values: { bot: BOT_ID, project: PROJECT_UUID, instance: "claudeAgent", model: "opus", title: "NoPause", prompt: "Do it.", "pause-at": "off" }, flags: {}, lists: {} },
          "launch",
          { now: () => NOW },
        );
        assert.equal(noPause.ok, true);
        assert.equal(noPause.held, undefined);
        assert.equal(launchedSpecs.length, 2);

        // 5. Explicit model launch with --force starts immediately anyway.
        const forcedExplicit = await launch(
          { values: { bot: BOT_ID, project: PROJECT_UUID, instance: "claudeAgent", model: "opus", title: "ForceExplicit", prompt: "Do it." }, flags: { force: true }, lists: {} },
          "launch",
          { now: () => NOW },
        );
        assert.equal(forcedExplicit.ok, true);
        assert.equal(forcedExplicit.held, undefined);
        assert.equal(launchedSpecs.length, 3);
      });
    } finally {
      unregister();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("explicit launch floor check prefers validated modelSelection.instanceId over an ignored --instance flag", async () => {
    const fake = {
      name: "codexfloor",
      connect: async () => ({}),
      turns: {
        launchOptions: () => ({ required: [] }),
        launch: async () => { throw new Error("should have held"); },
        send: async () => ({}),
        landing: async () => ({}),
        wait: async () => ({}),
      },
      models: {
        validate: (_session, args) => ({
          modelSelection: { instanceId: "codex", model: args.model },
          warnings: ["ignored --instance"],
        }),
        instanceOf: async () => null,
        set: async () => ({}),
      },
      usage: {
        read: async () => ({
          accounts: [account("codex", [win("codex_pro:primary", 2, isoIn(1 * HOUR_MS)), win("codex_pro:secondary", 80, isoIn(3 * DAY_MS), { kind: "weekly" })])],
        }),
        wakeReader: () => ({ forWake: async () => ({}) }),
      },
    };
    const home = mkdtempSync(path.join(tmpdir(), "gd-codex-floor-"));
    const unregister = registerBackend(fake);
    try {
      await withHome(home, async () => {
        process.env[BACKEND_ENV] = "codexfloor";
        setBotName(BOT_ID, "CoreBot");
        const held = await launch(
          { values: { bot: BOT_ID, instance: "unrelated", model: "gpt-6.2-sol", title: "Codex", prompt: "Do it." }, flags: {}, lists: {} },
          "launch",
          { now: () => NOW },
        );
        assert.equal(held.ok, true);
        assert.equal(held.held, true);
        assert.equal(held.instance, "codex");
        assert.equal(held.blockedBy[0].windowId, "codex_pro:primary");
      });
    } finally {
      unregister();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("watcher auto-starts a held launch when the window resets and sends a non-pooling informational wake (started and failed)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-hold-watch-"));
    const heldLaunchesFile = path.join(dir, "held-launches.json");
    let clock = NOW;
    let ag5h = 5;
    const delivered = [];
    const logs = [];
    let launchShouldFail = false;

    try {
      const entry = enqueueHeldLaunch(
        {
          bot: BOT_ID,
          backend: "t3",
          parentThreadId: OTHER_THREAD_ID,
          title: "Held feature",
          prompt: "Implement feature.",
          attachments: [],
          launchArgs: { autoModel: true, project: PROJECT_UUID, model: "auto", difficulty: 5 },
          blockedBy: [{ instance: "antigravity", model: "gemini-4-neon", windowId: "gemini-5h", percentLeft: 5, floor: 15, resetsAt: isoIn(1 * HOUR_MS) }],
          reason: "Held: under floor",
          expectedStartAt: isoIn(1 * HOUR_MS + 60_000),
        },
        { heldLaunchesFile, now: () => clock },
      );

      const watch = createHeldLaunchWatch(
        {
          log: (ev, f) => logs.push({ ev, ...f }),
          canSend: () => true,
          readConfig: () => ({ bots: { [BOT_ID]: { url: "https://hooks.example/x", key: "Bearer k", header: "Authorization" } } }),
          readSettings: () => ({}),
          deliver: async (_target, wake) => {
            delivered.push(wake);
            return { ok: true, status: 200, attempts: 1 };
          },
          openWorker: () => ({
            supports: (cap) => cap === "usage",
            usage: {
              read: async () => ({
                accounts: [
                  account("claudeAgent", [win("five_hour", 5, isoIn(2 * HOUR_MS)), win("seven_day", 60, isoIn(3.5 * DAY_MS), { kind: "weekly" })]),
                  account("antigravity", [win("gemini-5h", ag5h, isoIn(5 * HOUR_MS)), win("gemini-weekly", 80, isoIn(3.5 * DAY_MS), { kind: "weekly" })]),
                ],
              }),
            },
          }),
          launchRun: async (parsed, _cmd, launchDeps) => {
            if (launchShouldFail) throw new Error("worktree dirty");
            assert.equal(parsed.flags.force, true);
            assert.equal(launchDeps.prepicked.instance, "antigravity");
            assert.equal(launchDeps.parentThreadId, OTHER_THREAD_ID, "launched as from the thread it was held from");
            return {
              ok: true,
              threadId: THREAD_ID,
              projectId: PROJECT_UUID,
              instance: launchDeps.prepicked.instance,
              model: launchDeps.prepicked.model,
              effort: launchDeps.prepicked.effort,
              reason: launchDeps.prepicked.reason,
            };
          },
          later: () => {},
          now: () => clock,
        },
        { heldLaunchesFile },
      );

      // Before expectedStartAt: stays held, nothing launched or woken.
      await watch.pass();
      assert.equal(delivered.length, 0);
      assert.ok(readHeldLaunches({ heldLaunchesFile })[entry.id]);

      // Advance clock past expectedStartAt and reset Antigravity's 5h window to 100%: auto-starts and wakes bot!
      clock = NOW + 1 * HOUR_MS + 61_000;
      ag5h = 100;
      await watch.pass();
      assert.equal(delivered.length, 1);
      assert.equal(delivered[0].payload.status, HELD_LAUNCH_STATUS);
      assert.equal(delivered[0].payload.readNeeded, false);
      assert.equal(delivered[0].payload.threadId, THREAD_ID);
      assert.equal(delivered[0].payload.heldLaunch.outcome, "started");
      assert.equal(delivered[0].payload.heldLaunch.instance, "antigravity");
      assert.equal(delivered[0].payload.heldLaunch.effort, "high");
      assert.deepEqual(readHeldLaunches({ heldLaunchesFile }), {}, "entry removed once wake delivered");

      // Also test failure path: non-pooling informational wake with outcome "failed".
      launchShouldFail = true;
      enqueueHeldLaunch(
        {
          bot: BOT_ID,
          backend: "t3",
          title: "Failing held",
          prompt: "Do it.",
          attachments: [],
          launchArgs: { autoModel: true, project: PROJECT_UUID, model: "auto", difficulty: 5 },
          blockedBy: [],
          reason: "Held",
          expectedStartAt: new Date(clock - 1000).toISOString(),
        },
        { heldLaunchesFile, now: () => clock },
      );
      await watch.pass();
      assert.equal(delivered.length, 2);
      assert.equal(delivered[1].payload.status, HELD_LAUNCH_STATUS);
      assert.equal(delivered[1].payload.readNeeded, false);
      assert.equal(delivered[1].payload.heldLaunch.outcome, "failed");
      assert.match(delivered[1].payload.heldLaunch.error, /worktree dirty/);
      // Also test delivery failure after launch success: MUST NOT overwrite `started` wake with `failed`!
      launchShouldFail = false;
      const e2 = enqueueHeldLaunch(
        {
          bot: BOT_ID,
          backend: "t3",
          title: "Delivery hiccup",
          prompt: "Do it.",
          attachments: [],
          launchArgs: { autoModel: true, project: PROJECT_UUID, model: "auto", difficulty: 5 },
          blockedBy: [],
          reason: "Held",
          expectedStartAt: new Date(clock - 1000).toISOString(),
        },
        { heldLaunchesFile, now: () => clock },
      );
      let failDeliverOnce = true;
      const watchRetry = createHeldLaunchWatch(
        {
          log: (ev, f) => logs.push({ ev, ...f }),
          canSend: () => true,
          readConfig: () => ({ bots: { [BOT_ID]: { url: "https://hooks.example/x", key: "Bearer k", header: "Authorization" } } }),
          readSettings: () => ({}),
          deliver: async (_target, wake) => {
            if (failDeliverOnce) {
              failDeliverOnce = false;
              throw new Error("transient webhook timeout");
            }
            delivered.push(wake);
            return { ok: true, status: 200, attempts: 1 };
          },
          openWorker: () => ({
            supports: (cap) => cap === "usage",
            usage: {
              read: async () => ({
                accounts: [
                  account("antigravity", [win("gemini-5h", 100, isoIn(5 * HOUR_MS)), win("gemini-weekly", 80, isoIn(3.5 * DAY_MS), { kind: "weekly" })]),
                ],
              }),
            },
          }),
          launchRun: async (parsed, _cmd, launchDeps) => {
            assert.equal(parsed.values.key, heldLaunchCommandKey(e2.id));
            return { ok: true, threadId: THREAD_ID, projectId: PROJECT_UUID, instance: launchDeps.prepicked.instance, model: launchDeps.prepicked.model };
          },
          later: () => {},
          now: () => clock,
        },
        { heldLaunchesFile },
      );
      await watchRetry.pass();
      const afterDeliverThrow = readHeldLaunches({ heldLaunchesFile })[e2.id];
      assert.equal(afterDeliverThrow.state, "wake");
      assert.equal(afterDeliverThrow.wakePayload.heldLaunch.outcome, "started", "delivery failure must preserve started wake");
      await watchRetry.pass();
      assert.equal(delivered.at(-1).payload.heldLaunch.outcome, "started");
      assert.equal(readHeldLaunches({ heldLaunchesFile })[e2.id], undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("spawnHeldLaunch pins child backend env, cwd and idempotency --key", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-spawn-held-"));
    const fakeBin = path.join(dir, "fake-cli.mjs");
    writeFileSync(
      fakeBin,
      `let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => (stdin += d));
process.stdin.on("end", () => {
  process.stdout.write(JSON.stringify({
    ok: true,
    threadId: "th_child_1",
    argv: process.argv.slice(2),
    backendEnv: process.env.GROKBOT_DISPATCHER_BACKEND ?? null,
    parentEnv: process.env.T3CODE_THREAD_ID ?? null,
    dispatchedEnv: process.env.GROKBOT_DISPATCHER_THREAD ?? null,
    cwd: process.cwd(),
    stdin,
  }));
});\n`,
    );
    try {
      const parsed = parsedForHeld({
        id: "hold_abc123",
        bot: BOT_ID,
        backend: "codex",
        cwd: dir,
        title: "Codex task",
        prompt: "Hello prompt",
        attachments: [],
        launchArgs: { model: "gpt-6.2-sol", worktree: true },
      });
      // The watcher's own T3CODE_THREAD_ID (from the shell that started it) never passes on; the held one does.
      const env = { ...process.env, T3CODE_THREAD_ID: "th_watcher", GROKBOT_DISPATCHER_THREAD: "claude" };
      const res = await spawnHeldLaunch(parsed, "launch", { backend: "codex", cwd: dir, binPath: fakeBin, env });
      assert.equal(res.parentEnv, null);
      const fromThread = await spawnHeldLaunch(parsed, "launch", { backend: "codex", cwd: dir, binPath: fakeBin, env, parentThreadId: "th_lead" });
      assert.equal(fromThread.parentEnv, "th_lead");
      // A watcher a dispatched session started doesn't hide the held thread.
      assert.equal(fromThread.dispatchedEnv, null);
      assert.equal(res.ok, true);
      assert.equal(res.threadId, "th_child_1");
      assert.equal(res.backendEnv, "codex");
      assert.ok(res.argv.includes("--key") && res.argv.includes("held:hold_abc123"));
      assert.ok(res.argv.includes("--force"));
      assert.ok(res.argv.includes("--keep-pause"), "forced, but with the thresholds it was held with");
      assert.equal(res.stdin, "Hello prompt");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
