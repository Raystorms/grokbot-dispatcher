import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  checkExplicitLaunchFloor,
  enqueueHeldLaunch,
  readHeldLaunches,
} from "../lib/usage/held-launches.js";
import { createHeldLaunchWatch } from "../lib/watcher/held-launch-watch.js";
import { HELD_LAUNCH_STATUS } from "../lib/wake/statuses.js";
import { BACKEND_ENV, registerBackend } from "../lib/backend/index.js";
import { run as launch } from "../lib/cli/commands/launch.js";
import { setBotName } from "../lib/state/bots.js";
import { withHome } from "./cli-env.js";
import { BOT_ID, PROJECT_UUID, THREAD_ID } from "./fixtures.js";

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
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
