import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BACKEND_ENV, registerBackend } from "../lib/backend/index.js";
import { run as launch } from "../lib/cli/commands/launch.js";
import { run as next } from "../lib/cli/commands/next.js";
import { setBotName } from "../lib/state/bots.js";
import { readHeldLaunches, updateHeldLaunch } from "../lib/state/held-launch-store.js";
import { readNotifyConfig } from "../lib/state/notify-config.js";
import { RESUME_MARGIN_MS } from "../lib/usage/pause/policy.js";
import { createHeldLaunchWatch } from "../lib/watcher/held-launch-watch.js";
import { withHome } from "./cli-env.js";
import { BOT_ID, PROJECT_UUID, THREAD_ID } from "./fixtures.js";

/**
 * Launch, next, a held launch's recheck and launch --dry-run all decide a hold through lib/usage/launch-gate.js: the
 * same usage gives the same hold (reason, blocking windows, expected start) on every path. Next on a new --branch
 * decides it first (and so settles nothing), then its launch holds; a held launch's recheck writes the hold back.
 */

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
// Next's own launch reads the real clock: the windows reset in the future from it.
const NOW = Date.now();
const isoIn = (ms) => new Date(NOW + ms).toISOString();
const BACKEND = "gateparity";

const win = (id, remainingPercent, resetsAt, kind = "session") => ({ id, label: id, kind, usedPercent: 100 - remainingPercent, remainingPercent, resetsAt });
const account = (instanceId, windows) => ({ instanceId, driver: instanceId, authStatus: "authenticated", limitsAvailable: true, windows });

/** Both instances under their floors: Claude's 5-hour window at 5%, Antigravity's Gemini one at 8%. */
const usage = () => ({
  accounts: [
    account("claudeAgent", [win("five_hour", 5, isoIn(2 * HOUR_MS)), win("seven_day", 80, isoIn(3.5 * DAY_MS), "weekly")]),
    account("antigravity", [win("gemini-5h", 8, isoIn(1 * HOUR_MS)), win("gemini-weekly", 70, isoIn(3.5 * DAY_MS), "weekly")]),
  ],
});

function fakeBackend(launched) {
  return {
    name: BACKEND,
    connect: async () => ({}),
    turns: {
      launchOptions: () => ({ required: ["project", "instance"] }),
      launch: async (_session, spec) => {
        if (spec.dryRun) return {};
        launched.push("launch");
        throw new Error("should have held");
      },
      send: async () => ({}),
      landing: async () => ({}),
      wait: async () => ({}),
    },
    models: {
      validate: (_session, args) => ({ modelSelection: { instanceId: args.instanceId, model: args.model, ...(args.effort ? { effort: args.effort } : {}) }, warnings: [] }),
      instanceOf: async () => null,
      set: async () => ({}),
    },
    usage: { read: async () => usage(), wakeReader: () => ({ forWake: async () => ({}) }) },
    threads: { list: async () => [], get: async () => null, snapshot: async () => ({}), resolveId: async (_s, id) => id, owns: () => false },
  };
}

/** The hold as every path reports it. */
const holdOf = ({ reason, blockedBy, expectedStartAt }) => ({ reason, blockedBy, expectedStartAt });

/** Next from a finished thread (claudeAgent / opus) onto a new --branch: what it would settle is recorded in `settled`. */
async function runNext(values, worktreePath, settled) {
  const rec = { bot: BOT_ID, threadId: THREAD_ID, backend: BACKEND, projectId: PROJECT_UUID, instanceId: "claudeAgent", model: "opus", worktreePath, branch: "feature/a", state: "active" };
  return next({ values: { bot: BOT_ID, thread: THREAD_ID, branch: "feature/b", title: "Next", prompt: "Go.", ...values }, flags: {}, lists: {} }, "next", {
    resolveThread: async () => ({ threadId: THREAD_ID }),
    getThread: () => rec,
    selectedBackend: BACKEND,
    existsSync: () => true,
    now: () => NOW,
    organizeThread: async ({ action }) => {
      settled.push(action);
      return { threadId: THREAD_ID, action };
    },
  });
}

/** One watcher pass over a held launch made stale first, so the hold it reports is the one the recheck worked out. */
async function recheckHeld(holdId) {
  updateHeldLaunch(holdId, (cur) => ({ ...cur, reason: "stale", blockedBy: [], expectedStartAt: new Date(NOW - 1000).toISOString() }));
  let reads = 0;
  const watch = createHeldLaunchWatch({
    log: () => {},
    canSend: () => true,
    readConfig: () => readNotifyConfig(),
    readSettings: () => ({}),
    deliver: async () => ({ ok: true }),
    openWorker: () => ({
      backend: BACKEND,
      supports: (cap) => cap === "usage",
      usage: {
        read: async () => {
          reads += 1;
          return usage();
        },
      },
    }),
    launchRun: async () => {
      throw new Error("a held launch under its floor must not start");
    },
    later: () => {},
    now: () => NOW,
  });
  await watch.pass();
  assert.ok(reads > 0, "the recheck read usage");
  return readHeldLaunches()[holdId];
}

describe("launch, next and a held launch decide a usage-floor hold the same way (lib/usage/launch-gate.js)", () => {
  it("the same usage gives the same hold on every path, for an explicit --model and for --model auto", async () => {
    const launched = [];
    const home = mkdtempSync(path.join(tmpdir(), "gd-gate-parity-"));
    const worktreePath = mkdtempSync(path.join(tmpdir(), "gd-gate-parity-wt-"));
    const unregister = registerBackend(fakeBackend(launched));
    try {
      await withHome(home, async () => {
        process.env[BACKEND_ENV] = BACKEND;
        setBotName(BOT_ID, "CoreBot");
        const launchWith = (values, flags = {}) =>
          launch({ values: { bot: BOT_ID, project: PROJECT_UUID, title: "Task", prompt: "Do it.", ...values }, flags, lists: {} }, "launch", { now: () => NOW });

        // Explicit --model opus on claudeAgent: its 5-hour window (5%) is under the default 10% pause threshold.
        const viaLaunch = await launchWith({ instance: "claudeAgent", model: "opus" });
        assert.equal(viaLaunch.held, true);
        assert.equal(viaLaunch.instance, "claudeAgent");
        assert.deepEqual(viaLaunch.blockedBy.map((b) => b.windowId), ["five_hour"]);
        assert.equal(viaLaunch.expectedStartAt, isoIn(2 * HOUR_MS + RESUME_MARGIN_MS));

        const settled = [];
        const viaNext = await runNext({}, worktreePath, settled);
        assert.equal(viaNext.held, true);
        assert.deepEqual(settled, [], "next's own gate held it, so the finished thread was not settled first");
        assert.equal(viaNext.settledThreadId, null);
        assert.deepEqual(holdOf(viaNext), holdOf(viaLaunch));
        assert.equal(viaNext.instance, viaLaunch.instance);

        const viaHeld = await recheckHeld(viaLaunch.holdId);
        assert.deepEqual(holdOf(viaHeld), holdOf(viaLaunch));

        // --model auto --difficulty 5: every candidate is under its floor.
        const autoLaunch = await launchWith({ model: "auto", difficulty: "5" });
        assert.equal(autoLaunch.held, true);
        assert.equal(autoLaunch.blockedBy.length, 2);
        assert.equal(autoLaunch.expectedStartAt, isoIn(1 * HOUR_MS + RESUME_MARGIN_MS), "the first relevant reset");

        const autoSettled = [];
        const autoNext = await runNext({ model: "auto", difficulty: "5" }, worktreePath, autoSettled);
        assert.equal(autoNext.held, true);
        assert.deepEqual(autoSettled, []);
        assert.deepEqual(holdOf(autoNext), holdOf(autoLaunch));

        const autoHeld = await recheckHeld(autoLaunch.holdId);
        assert.deepEqual(holdOf(autoHeld), holdOf(autoLaunch));

        const dry = await launchWith({ model: "auto", difficulty: "5" }, { "dry-run": true });
        assert.deepEqual(dry.wouldHold, holdOf(autoLaunch));

        assert.deepEqual(launched, [], "nothing started");
      });
    } finally {
      unregister();
      rmSync(home, { recursive: true, force: true });
      rmSync(worktreePath, { recursive: true, force: true });
    }
  });
});
