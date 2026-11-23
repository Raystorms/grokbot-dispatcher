// The wake policy (lib/wake/policy.js): under `act` (the default) a run end waits out a settle window and one the
// agent moves past by itself is folded into the next wake (`foldedEnds`); only questions and approvals are
// re-sent. `all` keeps every end and re-send. A bot's own queued message cancelled before it starts wakes it.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createWatcherCore, RESEND_FIRST_MS } from "../lib/watcher/core/index.js";
import { pendingWork } from "../lib/backend/t3/pending-work.js";
import { planNotifications } from "../lib/watcher/core/planning.js";
import { parseNotifyConfig } from "../lib/state/notify-config.js";
import { readNotifyState, writeNotifyState } from "../lib/state/notify-state-store.js";
import { defaultPoolSeconds, resolveWakePolicy } from "../lib/wake/policy.js";
import { cliEnv } from "./cli-env.js";
import { BOT_ID, THREAD_ID } from "./fixtures.js";

/** What a restarted watcher reads: `state` written to a state file and read back through the store. */
function restartState(state) {
  const stateFile = path.join(mkdtempSync(path.join(tmpdir(), "gd-wake-state-")), "notify-state.json");
  writeNotifyState(state, { stateFile });
  return readNotifyState({ stateFile }).state;
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const run = (n) => `run:${THREAD_ID}:ordinal:${n}`;
const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};
const SUBAGENT = { taskId: "turn-item:delegated-task:x", kind: "subagent", description: "review", childThreadId: "thread:delegated-task:x" };
const at = (iso, sec) => new Date(Date.parse(iso) + sec * 1000).toISOString();

const shell = (o = {}) => ({
  id: THREAD_ID,
  projectId: "proj_1",
  title: "T",
  status: "completed",
  latestRunId: run(1),
  activeRunId: null,
  latestRunRequestedAt: "2026-10-23T08:59:00.000Z",
  latestRunStartedAt: "2026-10-23T09:00:00.000Z",
  latestRunCompletedAt: "2026-10-23T09:01:00.000Z",
  pendingRuntimeRequest: null,
  pendingBackgroundTasks: [],
  ...o,
});
const running = (n, startedAt, o = {}) => shell({ status: "running", latestRunId: run(n), activeRunId: run(n), latestRunStartedAt: startedAt, latestRunCompletedAt: null, ...o });
const completed = (n, startedAt, completedAt, o = {}) => shell({ latestRunId: run(n), latestRunStartedAt: startedAt, latestRunCompletedAt: completedAt, ...o });

/** Core with fakes on a fake clock; the bot's wake settings come from notify.json (`wake`), else `wakeDefaults`. */
function setup({ wake, wakeDefaults, now = "2026-10-23T09:00:00.000Z", state: saved } = {}) {
  const clock = { now: Date.parse(now) };
  const posts = [];
  const logs = [];
  const timers = [];
  const env = { runs: [], turnItems: [], readAt: null, failPosts: 0 };
  const state = saved ?? { createdAt: "2026-10-23T06:00:00.000Z", threads: {} };
  /** The state file as each write left it (gathered writes wait a minute: only the immediate ones land). */
  const writes = [];
  const tracked = [{ bot: "CoreBot", threadId: THREAD_ID }];
  const core = createWatcherCore({
    pendingWork,
    ...(wakeDefaults ? { wakeDefaults } : {}),
    state,
    persist: () => writes.push(JSON.parse(JSON.stringify(state))),
    persistCoalesceMs: 60_000,
    readTracked: () => tracked,
    readConfig: () => ({ bots: { CoreBot: { url: "https://hooks.example/x", key: "k", header: "Authorization" } }, ...(wake ? { wake } : {}) }),
    post: async (_e, payload) => {
      if (env.failPosts > 0) {
        env.failPosts--;
        return { ok: false, status: 503, attempts: 1, error: "unavailable" };
      }
      posts.push(payload);
      return { ok: true, status: 200, attempts: 1 };
    },
    log: (event, fields) => logs.push({ event, ...fields }),
    now: () => clock.now,
    later: (ms, fn) => timers.push({ due: clock.now + ms, fn }),
    fetchProjection: async () => ({ runs: env.runs, messages: [], turnItems: env.turnItems }),
    fetchResultProjection: async () => ({ runs: env.runs, visibleTurnItems: [] }),
    readSent: () => ({ messages: new Map(), requests: new Map() }),
    lastReadAt: () => env.readAt,
    readTakeovers: () => ({ threads: {} }),
    updateTakeover: () => null,
  });
  let seq = 1;
  /** The shell as T3 shows it at `iso`, then a pass (and any timers due). */
  const show = async (iso, thread) => {
    clock.now = Date.parse(iso);
    core.applyStreamValues([{ kind: "thread.updated", sequence: ++seq, thread }]);
    for (let i = 0; i < 3; i++) {
      for (const t of timers.splice(0)) {
        if (t.due <= clock.now) t.fn();
        else timers.push(t);
      }
      await core.evaluate();
      await flush();
    }
  };
  const start = async (thread) => {
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [thread] });
    await core.evaluate();
  };
  return { core, posts, logs, env, state, clock, timers, writes, tracked, show, start, nextSeq: () => ++seq };
}

describe("wake policy: settings", () => {
  it("defaults to act: a 45 s settle window, a 30 s pool and input-only re-sends", () => {
    assert.deepEqual(resolveWakePolicy({ bots: {} }, "CoreBot"), { wakePolicy: "act", settleSeconds: 45, settleMs: 45_000, poolSeconds: 30, poolMs: 30_000, approvalPoolSeconds: 5, approvalPoolMs: 5_000, capWakes: 3, capWindowSeconds: 300, capWindowMs: 300_000, resend: "input-only", settleAfterWork: true, holdWhileQueued: true, nudgeEarlyEnd: true, dropAfterStop: true, groupMerges: true, settledFinal: "drop" });
  });

  it("all keeps every end at once and every re-send; a bot's own fields win, matched case-insensitively", () => {
    const config = { wake: { corebot: { wakePolicy: "all" }, GuideBot: { settleSeconds: 60 }, ScribeBot: { wakePolicy: "all", resend: "off" } } };
    assert.deepEqual(resolveWakePolicy(config, "CoreBot"), { wakePolicy: "all", settleSeconds: 0, settleMs: 0, poolSeconds: 0, poolMs: 0, approvalPoolSeconds: 0, approvalPoolMs: 0, capWakes: 0, capWindowSeconds: 300, capWindowMs: 300_000, resend: "all", settleAfterWork: false, holdWhileQueued: false, nudgeEarlyEnd: false, dropAfterStop: false, groupMerges: false, settledFinal: "send" });
    assert.deepEqual(resolveWakePolicy(config, "GuideBot"), { wakePolicy: "act", settleSeconds: 60, settleMs: 60_000, poolSeconds: 30, poolMs: 30_000, approvalPoolSeconds: 5, approvalPoolMs: 5_000, capWakes: 3, capWindowSeconds: 300, capWindowMs: 300_000, resend: "input-only", settleAfterWork: true, holdWhileQueued: true, nudgeEarlyEnd: true, dropAfterStop: true, groupMerges: true, settledFinal: "drop" });
    assert.equal(resolveWakePolicy(config, "ScribeBot").resend, "off");
  });

  it("the watcher's defaults apply to a bot without its own entry, never mixed into another policy", () => {
    const defaults = { wakePolicy: "all" };
    assert.equal(resolveWakePolicy({}, "CoreBot", defaults).wakePolicy, "all");
    assert.deepEqual(resolveWakePolicy({ wake: { CoreBot: { wakePolicy: "act" } } }, "CoreBot", defaults), { wakePolicy: "act", settleSeconds: 45, settleMs: 45_000, poolSeconds: 30, poolMs: 30_000, approvalPoolSeconds: 5, approvalPoolMs: 5_000, capWakes: 3, capWindowSeconds: 300, capWindowMs: 300_000, resend: "input-only", settleAfterWork: true, holdWhileQueued: true, nudgeEarlyEnd: true, dropAfterStop: true, groupMerges: true, settledFinal: "drop" });
  });

  it("settings.json's wakePoolSeconds is the pool window of every act bot that set none; 30 when it is unset or unusable", () => {
    assert.equal(defaultPoolSeconds({ wakePoolSeconds: 60 }), 60);
    assert.equal(defaultPoolSeconds({ wakePoolSeconds: 0 }), 0);
    for (const bad of [{}, { wakePoolSeconds: -1 }, { wakePoolSeconds: 601 }, { wakePoolSeconds: "x" }, { wakePoolSeconds: 1.5 }, null]) assert.equal(defaultPoolSeconds(bad), undefined, JSON.stringify(bad));
    const config = { wake: { GuideBot: { poolSeconds: 5 }, ScribeBot: { wakePolicy: "all" }, KitBot: { settleSeconds: 10 } } };
    assert.deepEqual([resolveWakePolicy(config, "CoreBot", undefined, 60).poolSeconds, resolveWakePolicy(config, "CoreBot", undefined, 60).poolMs], [60, 60_000]);
    assert.equal(resolveWakePolicy(config, "KitBot", undefined, 0).poolSeconds, 0, "a bot with other settings of its own still takes the default");
    assert.equal(resolveWakePolicy(config, "GuideBot", undefined, 60).poolSeconds, 5, "the bot's own --pool wins");
    assert.equal(resolveWakePolicy(config, "ScribeBot", undefined, 60).poolSeconds, 0, "all still sends every wake at once");
    assert.equal(resolveWakePolicy(config, "CoreBot", undefined, undefined).poolSeconds, 30);
    assert.equal(resolveWakePolicy(config, "CoreBot", undefined, "bad").poolSeconds, 30);
  });

  it("notify.json keeps only usable wake settings", () => {
    const cfg = parseNotifyConfig(
      JSON.stringify({ bots: {}, wake: { CoreBot: { wakePolicy: "some", settleSeconds: 9999, resend: "all" }, GuideBot: "act", KitBot: { settleSeconds: 30, extra: 1 }, TestBot: { poolSeconds: 90 }, ScribeBot: { poolSeconds: -1 } } }),
    );
    assert.deepEqual(cfg.wake, { CoreBot: { resend: "all" }, KitBot: { settleSeconds: 30 }, TestBot: { poolSeconds: 90 } });
    // The filters: booleans only (an "on" string in the file is not one), and settledFinal's two modes.
    const filters = parseNotifyConfig(JSON.stringify({ bots: {}, wake: { CoreBot: { holdWhileQueued: false, nudgeEarlyEnd: "on", settledFinal: "send" }, KitBot: { settledFinal: "maybe", groupMerges: true } } }));
    assert.deepEqual(filters.wake, { CoreBot: { holdWhileQueued: false, settledFinal: "send" }, KitBot: { groupMerges: true } });
    assert.equal(parseNotifyConfig(JSON.stringify({ bots: {} })).wake, undefined);
  });

  it("notify wake sets, shows and resets a bot's settings", () => {
    const home = mkdtempSync(path.join(tmpdir(), "gd-wake-cli-"));
    const cli = (...args) => {
      const r = spawnSync(process.execPath, [path.join(ROOT, "bin", "grokbot-dispatcher.mjs"), "notify", ...args], { encoding: "utf8", env: cliEnv(home) });
      return JSON.parse(r.stdout);
    };
    const set = cli("wake", "--bot", BOT_ID, "--policy", "all", "--resend", "input-only");
    assert.deepEqual([set.ok, set.wake, set.effective], [true, { wakePolicy: "all", resend: "input-only" }, { wakePolicy: "all", settleSeconds: 0, poolSeconds: 0, approvalPoolSeconds: 0, capWakes: 0, capWindowSeconds: 300, resend: "input-only", settleAfterWork: false, holdWhileQueued: false, nudgeEarlyEnd: false, dropAfterStop: false, groupMerges: false, settledFinal: "send" }]);
    // Fields not given are kept.
    assert.deepEqual(cli("wake", "--bot", BOT_ID.toUpperCase(), "--settle", "60").wake, { wakePolicy: "all", resend: "input-only", settleSeconds: 60 });
    assert.deepEqual(cli("list").wake, { [BOT_ID]: { wakePolicy: "all", resend: "input-only", settleSeconds: 60 } });
    // The pool window, per bot: set, kept, and in force.
    const pool = cli("wake", "--bot", BOT_ID, "--pool", "90");
    assert.deepEqual([pool.wake.poolSeconds, pool.effective.poolSeconds], [90, 90]);
    assert.match(cli("wake", "--bot", BOT_ID, "--pool", "601").error, /--pool must be whole seconds, 0-600/);
    // The approval gather window and the per-thread wake cap, per bot.
    const cap = cli("wake", "--bot", BOT_ID, "--approval-pool", "8", "--cap", "5", "--cap-window", "120");
    assert.deepEqual(
      [cap.wake.approvalPoolSeconds, cap.wake.capWakes, cap.wake.capWindowSeconds, cap.effective.capWakes, cap.effective.capWindowSeconds, cap.effective.approvalPoolSeconds],
      [8, 5, 120, 5, 120, 8],
    );
    assert.match(cli("wake", "--bot", BOT_ID, "--cap-window", "10").error, /--cap-window must be whole seconds, 30-3600/);
    assert.match(cli("wake", "--bot", BOT_ID, "--cap", "-1").error, /--cap must be a whole number/);
    const reset = cli("wake", "--bot", BOT_ID, "--reset");
    assert.deepEqual([reset.wake, reset.effective], [null, { wakePolicy: "act", settleSeconds: 45, poolSeconds: 30, approvalPoolSeconds: 5, capWakes: 3, capWindowSeconds: 300, resend: "input-only", settleAfterWork: true, holdWhileQueued: true, nudgeEarlyEnd: true, dropAfterStop: true, groupMerges: true, settledFinal: "drop" }]);
    // The wake filters, each on or off per bot, and what a settled thread's final wake does.
    const filters = cli("wake", "--bot", BOT_ID, "--hold-queued", "off", "--nudge-early-end", "OFF", "--settled-final", "send", "--group-merges", "on");
    assert.deepEqual(filters.wake, { holdWhileQueued: false, nudgeEarlyEnd: false, settledFinal: "send", groupMerges: true });
    assert.deepEqual([filters.effective.holdWhileQueued, filters.effective.nudgeEarlyEnd, filters.effective.settledFinal, filters.effective.dropAfterStop], [false, false, "send", true]);
    assert.match(cli("wake", "--bot", BOT_ID, "--drop-after-stop", "maybe").error, /--drop-after-stop must be on or off/);
    assert.match(cli("wake", "--bot", BOT_ID, "--settled-final", "keep").error, /--settled-final must be one of: drop, send/);
    cli("wake", "--bot", BOT_ID, "--reset");
    // The dispatcher's default pool window (settings.json) is what a bot without its own gets.
    writeFileSync(path.join(home, ".grokbot-dispatcher", "settings.json"), JSON.stringify({ wakePoolSeconds: 12 }));
    assert.equal(cli("wake", "--bot", BOT_ID, "--settle", "50").effective.poolSeconds, 12);
    assert.equal(cli("wake", "--bot", BOT_ID, "--pool", "3").effective.poolSeconds, 3);
    cli("wake", "--bot", BOT_ID, "--reset");
    // Reset left no empty map behind (read as the file is: `notify list` would show {} either way).
    assert.equal(JSON.parse(readFileSync(path.join(home, ".grokbot-dispatcher", "notify.json"), "utf8")).wake, undefined);
    for (const bad of [["--policy", "some"], ["--settle", "-1"], ["--settle", "601"], ["--resend", "never"], []]) {
      assert.equal(cli("wake", "--bot", BOT_ID, ...bad).ok, false, bad.join(" "));
    }
  });
});

describe("wake policy act: settle window", () => {
  it("a turn the agent carries on from by itself within the window wakes once, for the later end, listing the earlier one", async () => {
    const s = setup();
    await s.start(running(1, "2026-10-23T09:00:00.000Z"));
    await s.show("2026-10-23T09:01:00.000Z", completed(1, "2026-10-23T09:00:00.000Z", "2026-10-23T09:01:00.000Z"));
    await s.show("2026-10-23T09:01:20.000Z", completed(1, "2026-10-23T09:00:00.000Z", "2026-10-23T09:01:00.000Z"));
    assert.deepEqual(s.posts, [], "nothing within the window");
    assert.ok(s.logs.some((l) => l.event === "hold-settle" && l.settleSec === 45));
    // A background command's hand-back starts run 2 30 s after run 1 ended.
    await s.show("2026-10-23T09:01:30.000Z", running(2, "2026-10-23T09:01:30.000Z"));
    assert.ok(s.logs.some((l) => l.event === "skip-moved-on" && l.settling && l.status === "completed"));
    await s.show("2026-10-23T09:04:00.000Z", completed(2, "2026-10-23T09:01:30.000Z", "2026-10-23T09:04:00.000Z"));
    assert.deepEqual(s.posts, []);
    await s.show("2026-10-23T09:04:46.000Z", completed(2, "2026-10-23T09:01:30.000Z", "2026-10-23T09:04:00.000Z"));
    assert.deepEqual(
      s.posts.map((p) => [p.status, p.at, p.foldedEnds]),
      [["completed", "2026-10-23T09:04:00.000Z", [{ status: "completed", runId: run(1), at: "2026-10-23T09:01:00.000Z" }]]],
    );
    // Told: the next wake doesn't carry them again.
    await s.show("2026-10-23T09:05:00.000Z", running(3, "2026-10-23T09:05:00.000Z"));
    await s.show("2026-10-23T09:07:00.000Z", completed(3, "2026-10-23T09:05:00.000Z", "2026-10-23T09:06:00.000Z"));
    assert.deepEqual(s.posts.map((p) => [p.status, p.foldedEnds]), [["completed", s.posts[0].foldedEnds], ["completed", undefined]]);
  });

  it("a real finish goes out when its window ends (a timer, not the next poll)", async () => {
    const s = setup();
    await s.start(running(1, "2026-10-23T09:00:00.000Z"));
    await s.show("2026-10-23T09:01:00.000Z", completed(1, "2026-10-23T09:00:00.000Z", "2026-10-23T09:01:00.000Z"));
    assert.deepEqual(s.posts, []);
    const timer = s.timers.find((t) => t.due >= Date.parse("2026-10-23T09:01:45.000Z"));
    assert.ok(timer && timer.due - Date.parse("2026-10-23T09:01:45.000Z") < 1000, "re-checked when the window ends");
    s.clock.now = timer.due;
    s.timers.splice(s.timers.indexOf(timer), 1);
    timer.fn();
    await flush();
    assert.deepEqual(s.posts.map((p) => p.status), ["completed"]);
  });

  it("the window counts from the run's end: an end learned of late goes out at once", async () => {
    const s = setup({ now: "2026-10-23T09:05:00.000Z" });
    await s.start(running(1, "2026-10-23T09:00:00.000Z"));
    await s.show("2026-10-23T09:05:01.000Z", completed(1, "2026-10-23T09:00:00.000Z", "2026-10-23T09:01:00.000Z"));
    assert.deepEqual(s.posts.map((p) => p.status), ["completed"]);
  });

  it("failed and cancelled ends wait too; questions and limits go out at once, approvals after their short gather window", async () => {
    const s = setup();
    await s.start(running(1, "2026-10-23T09:00:00.000Z"));
    await s.show("2026-10-23T09:00:30.000Z", running(1, "2026-10-23T09:00:00.000Z", { pendingRuntimeRequest: { id: "q1", kind: "user_input", createdAt: "2026-10-23T09:00:30.000Z" } }));
    assert.deepEqual(s.posts.map((p) => p.status), ["question-pending"]);
    const asking = running(1, "2026-10-23T09:00:00.000Z", { pendingRuntimeRequest: { id: "a1", kind: "command", createdAt: "2026-10-23T09:00:40.000Z" } });
    await s.show("2026-10-23T09:00:40.000Z", asking);
    assert.deepEqual(s.posts.map((p) => p.status), ["question-pending"], "the approval waits for others of its thread");
    await s.show("2026-10-23T09:00:45.000Z", asking);
    assert.deepEqual(s.posts.map((p) => p.status), ["question-pending", "approval-pending"]);
    await s.show("2026-10-23T09:01:00.000Z", completed(1, "2026-10-23T09:00:00.000Z", "2026-10-23T09:01:00.000Z", { status: "failed" }));
    assert.equal(s.posts.length, 2, "a failure waits out the window");
    await s.show("2026-10-23T09:02:00.000Z", running(2, "2026-10-23T09:02:00.000Z"));
    const limit = { status: "failed", lastErrorClass: "usage_limit", usageLimitResetAt: "2026-10-23T14:00:00.000Z" };
    await s.show("2026-10-23T09:03:00.000Z", completed(2, "2026-10-23T09:02:00.000Z", "2026-10-23T09:03:00.000Z", limit));
    assert.deepEqual(s.posts.map((p) => p.status), ["question-pending", "approval-pending", "limit"]);
    // The failure the agent moved past is listed with the limit wake.
    assert.deepEqual(s.posts[2].foldedEnds, [{ status: "failed", runId: run(1), at: "2026-10-23T09:01:00.000Z" }]);
  });

  it("settleSeconds 0, or wakePolicy all, sends a run end at once", async () => {
    for (const wake of [{ CoreBot: { settleSeconds: 0 } }, { CoreBot: { wakePolicy: "all" } }]) {
      const s = setup({ wake });
      await s.start(running(1, "2026-10-23T09:00:00.000Z"));
      await s.show("2026-10-23T09:01:00.000Z", completed(1, "2026-10-23T09:00:00.000Z", "2026-10-23T09:01:00.000Z"));
      assert.deepEqual(s.posts.map((p) => p.status), ["completed"], JSON.stringify(wake));
    }
  });

  it("a completion held for a delegated task whose result starts the next turn is listed in that turn's wake", async () => {
    const s = setup();
    await s.start(running(1, "2026-10-23T09:00:00.000Z"));
    await s.show("2026-10-23T09:01:00.000Z", completed(1, "2026-10-23T09:00:00.000Z", "2026-10-23T09:01:00.000Z", { pendingBackgroundTasks: [SUBAGENT] }));
    await s.show("2026-10-23T09:10:00.000Z", running(2, "2026-10-23T09:10:00.000Z"));
    await s.show("2026-10-23T09:12:00.000Z", completed(2, "2026-10-23T09:10:00.000Z", "2026-10-23T09:12:00.000Z"));
    await s.show("2026-10-23T09:13:00.000Z", completed(2, "2026-10-23T09:10:00.000Z", "2026-10-23T09:12:00.000Z"));
    assert.deepEqual(
      s.posts.map((p) => [p.status, p.foldedEnds]),
      [["completed", [{ status: "completed", runId: run(1), at: "2026-10-23T09:01:00.000Z" }]]],
    );
  });
});

describe("wake policy act: runs looked up behind a newer one", () => {
  it("an end behind a newer run that has started is folded into that run's wake", async () => {
    const s = setup();
    await s.start(running(7, "2026-10-23T09:00:00.000Z"));
    s.env.runs = [{ id: run(7), status: "running", startedAt: "2026-10-23T09:00:00.000Z" }];
    // Follow-up 8 queued behind run 7 (then cancelled unseen), then follow-up 9.
    await s.show("2026-10-23T09:02:00.000Z", shell({ status: "queued", latestRunId: run(8), activeRunId: run(7), latestRunStartedAt: null, latestRunCompletedAt: null }));
    await s.show("2026-10-23T09:03:00.000Z", shell({ status: "queued", latestRunId: run(9), activeRunId: run(7), latestRunStartedAt: null, latestRunCompletedAt: null }));
    s.env.runs = [
      { id: run(7), status: "completed", startedAt: "2026-10-23T09:00:00.000Z", completedAt: "2026-10-23T09:04:00.000Z" },
      { id: run(8), status: "cancelled", startedAt: null, completedAt: "2026-10-23T09:02:30.000Z" },
      { id: run(9), status: "running", startedAt: "2026-10-23T09:04:01.000Z" },
    ];
    await s.show("2026-10-23T09:04:01.000Z", running(9, "2026-10-23T09:04:01.000Z"));
    await s.show("2026-10-23T09:06:00.000Z", completed(9, "2026-10-23T09:04:01.000Z", "2026-10-23T09:06:00.000Z"));
    await s.show("2026-10-23T09:07:00.000Z", completed(9, "2026-10-23T09:04:01.000Z", "2026-10-23T09:06:00.000Z"));
    assert.deepEqual(
      s.posts.map((p) => [p.status, p.at, p.foldedEnds]),
      [
        [
          "completed",
          "2026-10-23T09:06:00.000Z",
          [
            { status: "cancelled", runId: run(8), at: "2026-10-23T09:02:30.000Z", unstarted: true },
            { status: "completed", runId: run(7), at: "2026-10-23T09:04:00.000Z" },
          ],
        ],
      ],
    );
  });

  it("with holdWhileQueued off, an end behind a newer run that hasn't started waits out the window, then goes out", async () => {
    const s = setup({ wake: { CoreBot: { holdWhileQueued: false } } });
    await s.start(running(7, "2026-10-23T09:00:00.000Z"));
    s.env.runs = [{ id: run(7), status: "running", startedAt: "2026-10-23T09:00:00.000Z" }];
    await s.show("2026-10-23T09:02:00.000Z", shell({ status: "queued", latestRunId: run(8), activeRunId: run(7), latestRunStartedAt: null, latestRunCompletedAt: null }));
    s.env.runs = [
      { id: run(7), status: "completed", startedAt: "2026-10-23T09:00:00.000Z", completedAt: "2026-10-23T09:04:00.000Z" },
      { id: run(8), status: "queued", startedAt: null },
    ];
    const queued8 = shell({ status: "queued", latestRunId: run(8), activeRunId: null, latestRunStartedAt: null, latestRunCompletedAt: null });
    await s.show("2026-10-23T09:04:00.000Z", queued8);
    assert.deepEqual(s.posts, []);
    await s.show("2026-10-23T09:04:46.000Z", queued8);
    assert.deepEqual(s.posts.map((p) => [p.status, p.at]), [["completed", "2026-10-23T09:04:00.000Z"]]);
  });
});

describe("wake policy: re-sends", () => {
  const unread = at("2026-10-23T09:01:00.000Z", RESEND_FIRST_MS / 1000 + 60);

  it("input-only (the default): an unread completion is not re-sent, an unread question is", async () => {
    const s = setup({ wake: { CoreBot: { settleSeconds: 0 } } });
    await s.start(running(1, "2026-10-23T09:00:00.000Z"));
    await s.show("2026-10-23T09:01:00.000Z", completed(1, "2026-10-23T09:00:00.000Z", "2026-10-23T09:01:00.000Z"));
    await s.show(unread, completed(1, "2026-10-23T09:00:00.000Z", "2026-10-23T09:01:00.000Z"));
    assert.deepEqual(s.posts.map((p) => [p.status, p.resend ?? 0]), [["completed", 0]]);

    const q = setup();
    const asking = running(1, "2026-10-23T09:00:00.000Z", { pendingRuntimeRequest: { id: "q1", kind: "user_input", createdAt: "2026-10-23T09:01:00.000Z" } });
    await q.start(running(1, "2026-10-23T09:00:00.000Z"));
    await q.show("2026-10-23T09:01:00.000Z", asking);
    await q.show(unread, asking);
    assert.deepEqual(q.posts.map((p) => [p.status, p.resend ?? 0]), [["question-pending", 0], ["question-pending", 1]]);
  });

  it("all: an unread completion is re-sent, but not once a message was written in the thread after the wake", async () => {
    const s = setup({ wake: { CoreBot: { wakePolicy: "all" } } });
    await s.start(running(1, "2026-10-23T09:00:00.000Z"));
    const done = completed(1, "2026-10-23T09:00:00.000Z", "2026-10-23T09:01:00.000Z");
    await s.show("2026-10-23T09:01:00.000Z", done);
    await s.show(unread, done);
    assert.deepEqual(s.posts.map((p) => p.resend ?? 0), [0, 1]);

    const b = setup({ wake: { CoreBot: { wakePolicy: "all" } } });
    await b.start(running(1, "2026-10-23T09:00:00.000Z"));
    await b.show("2026-10-23T09:01:00.000Z", done);
    // The bot answered in the thread (its message is still queued, so the state is the same).
    await b.show(unread, { ...done, latestUserMessageAt: "2026-10-23T09:05:00.000Z" });
    assert.deepEqual(b.posts.map((p) => p.resend ?? 0), [0]);
  });

  it("off: nothing is re-sent", async () => {
    const s = setup({ wake: { CoreBot: { resend: "off" } } });
    const asking = running(1, "2026-10-23T09:00:00.000Z", { pendingRuntimeRequest: { id: "q1", kind: "user_input", createdAt: "2026-10-23T09:01:00.000Z" } });
    await s.start(running(1, "2026-10-23T09:00:00.000Z"));
    await s.show("2026-10-23T09:01:00.000Z", asking);
    await s.show(unread, asking);
    assert.deepEqual(s.posts.map((p) => p.resend ?? 0), [0]);
  });
});

describe("wake: the bot's own queued message cancelled before it started", () => {
  const woken = {
    bot: "CoreBot",
    key: `completed:${run(2)}`,
    status: "completed",
    at: "2026-10-23T09:20:00.000Z",
    sentAt: "2026-10-23T09:20:00.000Z",
    outcome: "notified",
    payload: { status: "completed", at: "2026-10-23T09:20:00.000Z" },
  };
  const cancel = shell({ status: "cancelled", latestRunId: run(3), latestRunStartedAt: null, latestRunCompletedAt: "2026-10-23T09:29:00.000Z" });
  const plan = (live) =>
    planNotifications({
      tracked: [{ bot: "CoreBot", threadId: THREAD_ID }],
      liveById: new Map([[THREAD_ID, live]]),
      state: { threads: { [THREAD_ID]: woken } },
      baseline: false,
      notBefore: "2026-10-23T00:00:00Z",
      isConfigured: () => true,
      nowIso: "2026-10-23T09:30:00.000Z",
    });

  it("a message written after the bot's last wake: the cancel wakes it, marked unstarted", () => {
    const { send, record } = plan({ ...cancel, latestUserMessageAt: "2026-10-23T09:25:00.000Z" });
    assert.deepEqual(record, {});
    assert.deepEqual(send.map((i) => [i.key, i.payload.status, i.payload.unstarted]), [[`cancelled:${run(3)}`, "cancelled", true]]);
  });

  it("no message since: folded into the last wake's record as before", () => {
    for (const latestUserMessageAt of [undefined, "2026-10-23T09:10:00.000Z"]) {
      const { send, record } = plan({ ...cancel, latestUserMessageAt });
      assert.deepEqual(send, []);
      assert.equal(record[THREAD_ID].covers, `cancelled:${run(3)}`);
    }
  });

  it("end to end: woken once (after the settle window), not again", async () => {
    const s = setup();
    await s.start(running(1, "2026-10-23T09:00:00.000Z"));
    const done = completed(1, "2026-10-23T09:00:00.000Z", "2026-10-23T09:01:00.000Z");
    await s.show("2026-10-23T09:01:00.000Z", done);
    await s.show("2026-10-23T09:01:46.000Z", done);
    assert.deepEqual(s.posts.map((p) => p.status), ["completed"]);
    // The bot sends a follow-up; it is queued, then cancelled before it starts.
    const queued = shell({ status: "queued", latestRunId: run(2), latestRunStartedAt: null, latestRunCompletedAt: null, latestUserMessageAt: "2026-10-23T09:05:00.000Z" });
    await s.show("2026-10-23T09:05:00.000Z", queued);
    const cancelled = { ...queued, status: "cancelled", latestRunCompletedAt: "2026-10-23T09:05:30.000Z" };
    await s.show("2026-10-23T09:05:30.000Z", cancelled);
    await s.show("2026-10-23T09:06:16.000Z", cancelled);
    await s.show("2026-10-23T11:00:00.000Z", cancelled);
    assert.deepEqual(s.posts.map((p) => [p.status, p.unstarted]), [["completed", undefined], ["cancelled", true]]);
  });
});

describe("wake: an end dropped right before its POST is listed in the next wake (any policy)", () => {
  it("skip-moved-on folds the dropped completion into the next one", async () => {
    const s = setup({ wake: { CoreBot: { wakePolicy: "all" } } });
    await s.start(running(1, "2026-10-23T09:00:00.000Z"));
    // Run 1 completes and run 2 starts in the same chunk, before the completion's POST.
    s.clock.now = Date.parse("2026-10-23T09:01:00.000Z");
    s.core.applyStreamValues([
      { kind: "thread.updated", sequence: s.nextSeq(), thread: completed(1, "2026-10-23T09:00:00.000Z", "2026-10-23T09:01:00.000Z") },
      { kind: "thread.updated", sequence: s.nextSeq(), thread: running(2, "2026-10-23T09:01:01.000Z") },
    ]);
    await flush();
    assert.deepEqual(s.posts, []);
    await s.show("2026-10-23T09:05:00.000Z", completed(2, "2026-10-23T09:01:01.000Z", "2026-10-23T09:05:00.000Z"));
    assert.deepEqual(
      s.posts.map((p) => [p.status, p.foldedEnds]),
      [["completed", [{ status: "completed", runId: run(1), at: "2026-10-23T09:01:00.000Z" }]]],
    );
  });
});

describe("wake policy: review regressions (round 1)", () => {
  it("with holdWhileQueued off, a follow-up only queued during the window doesn't swallow the completion: it goes out once due", async () => {
    const s = setup({ wake: { CoreBot: { holdWhileQueued: false } } });
    await s.start(running(1, "2026-10-23T09:00:00.000Z"));
    await s.show("2026-10-23T09:01:00.000Z", completed(1, "2026-10-23T09:00:00.000Z", "2026-10-23T09:01:00.000Z"));
    const queued = shell({ status: "queued", latestRunId: run(2), latestRunStartedAt: null, latestRunCompletedAt: null });
    await s.show("2026-10-23T09:01:10.000Z", queued);
    assert.deepEqual(s.posts, []);
    await s.show("2026-10-23T09:01:46.000Z", queued);
    assert.deepEqual(s.posts.map((p) => [p.status, p.at, p.foldedEnds]), [["completed", "2026-10-23T09:01:00.000Z", undefined]]);
    // Then cancelled before it started: no wake of its own (the completion's record stands for it).
    const cancelled = { ...queued, status: "cancelled", latestRunCompletedAt: "2026-10-23T09:02:00.000Z" };
    await s.show("2026-10-23T09:02:00.000Z", cancelled);
    await s.show("2026-10-23T09:05:00.000Z", cancelled);
    assert.equal(s.posts.length, 1);
  });

  it("a usage-limit stop found behind a queued run wakes as limit at once, while that run hasn't started", async () => {
    const s = setup();
    await s.start(running(1, "2026-10-23T09:00:00.000Z"));
    s.env.runs = [{ id: run(1), status: "running", startedAt: "2026-10-23T09:00:00.000Z" }];
    await s.show("2026-10-23T09:02:00.000Z", shell({ status: "queued", latestRunId: run(2), activeRunId: run(1), latestRunStartedAt: null, latestRunCompletedAt: null }));
    s.env.runs = [
      { id: run(1), status: "failed", startedAt: "2026-10-23T09:00:00.000Z", completedAt: "2026-10-23T09:03:00.000Z" },
      { id: run(2), status: "queued" },
    ];
    s.env.turnItems = [{ type: "error", runId: run(1), failure: { class: "usage_limit", resetAt: "2026-10-23T14:00:00.000Z" } }];
    await s.show("2026-10-23T09:03:01.000Z", shell({ status: "queued", latestRunId: run(2), activeRunId: null, latestRunStartedAt: null, latestRunCompletedAt: null }));
    assert.deepEqual(s.posts.map((p) => [p.status, p.resetAt]), [["limit", "2026-10-23T14:00:00.000Z"]]);
  });

  it("a usage-limit stop found behind a run that already started is folded into that run's wake: the thread resumed from it", async () => {
    const s = setup();
    await s.start(running(1, "2026-10-23T09:00:00.000Z"));
    s.env.runs = [{ id: run(1), status: "running", startedAt: "2026-10-23T09:00:00.000Z" }];
    await s.show("2026-10-23T09:02:00.000Z", shell({ status: "queued", latestRunId: run(2), activeRunId: run(1), latestRunStartedAt: null, latestRunCompletedAt: null }));
    s.env.runs = [
      { id: run(1), status: "failed", startedAt: "2026-10-23T09:00:00.000Z", completedAt: "2026-10-23T09:03:00.000Z" },
      { id: run(2), status: "running", startedAt: "2026-10-23T09:03:01.000Z" },
    ];
    s.env.turnItems = [{ type: "error", runId: run(1), failure: { class: "usage_limit", resetAt: "2026-10-23T14:00:00.000Z" } }];
    await s.show("2026-10-23T09:03:01.000Z", running(2, "2026-10-23T09:03:01.000Z"));
    assert.deepEqual(s.posts, [], "no limit wake for a thread that is running again");
    await s.show("2026-10-23T09:10:00.000Z", shell({ latestRunId: run(2), latestRunStartedAt: "2026-10-23T09:03:01.000Z", latestRunCompletedAt: "2026-10-23T09:10:00.000Z" }));
    await s.show("2026-10-23T09:11:00.000Z", shell({ latestRunId: run(2), latestRunStartedAt: "2026-10-23T09:03:01.000Z", latestRunCompletedAt: "2026-10-23T09:10:00.000Z" }));
    assert.deepEqual(s.posts.map((p) => [p.status, p.foldedEnds?.map((e) => e.status)]), [["completed", ["limit"]]]);
  });

  it("folded ends a delivered wake carried are gone from the state file with its record (a restart doesn't repeat them)", async () => {
    const s = setup();
    await s.start(running(1, "2026-10-23T09:00:00.000Z"));
    await s.show("2026-10-23T09:01:00.000Z", completed(1, "2026-10-23T09:00:00.000Z", "2026-10-23T09:01:00.000Z"));
    await s.show("2026-10-23T09:01:30.000Z", running(2, "2026-10-23T09:01:30.000Z"));
    await s.show("2026-10-23T09:03:00.000Z", completed(2, "2026-10-23T09:01:30.000Z", "2026-10-23T09:03:00.000Z"));
    await s.show("2026-10-23T09:03:46.000Z", completed(2, "2026-10-23T09:01:30.000Z", "2026-10-23T09:03:00.000Z"));
    assert.equal(s.posts.length, 1);
    assert.equal(s.posts[0].foldedEnds.length, 1);
    // A crash right after: a new watcher starts from what was written, and the next turn's wake lists nothing.
    const r = setup({ state: restartState(s.writes.at(-1)), now: "2026-10-23T09:04:00.000Z" });
    await r.start(running(3, "2026-10-23T09:04:00.000Z"));
    await r.show("2026-10-23T09:05:00.000Z", completed(3, "2026-10-23T09:04:00.000Z", "2026-10-23T09:05:00.000Z"));
    await r.show("2026-10-23T09:05:46.000Z", completed(3, "2026-10-23T09:04:00.000Z", "2026-10-23T09:05:00.000Z"));
    assert.deepEqual(r.posts.map((p) => [p.status, p.foldedEnds]), [["completed", undefined]]);
  });

  it("a run only queued behind a delegated task, then replaced, is never listed as completed", async () => {
    const s = setup();
    await s.start(running(1, "2026-10-23T09:00:00.000Z"));
    const done = completed(1, "2026-10-23T09:00:00.000Z", "2026-10-23T09:01:00.000Z");
    await s.show("2026-10-23T09:01:00.000Z", done);
    await s.show("2026-10-23T09:01:46.000Z", done);
    assert.deepEqual(s.posts.map((p) => p.status), ["completed"]);
    // Run 2 queued behind a delegated task with nothing running, then run 3 takes over.
    await s.show("2026-10-23T09:02:00.000Z", shell({ status: "queued", latestRunId: run(2), latestRunStartedAt: null, latestRunCompletedAt: null, pendingBackgroundTasks: [SUBAGENT] }));
    await s.show("2026-10-23T09:03:00.000Z", running(3, "2026-10-23T09:03:00.000Z"));
    await s.show("2026-10-23T09:04:00.000Z", completed(3, "2026-10-23T09:03:00.000Z", "2026-10-23T09:04:00.000Z"));
    await s.show("2026-10-23T09:04:46.000Z", completed(3, "2026-10-23T09:03:00.000Z", "2026-10-23T09:04:00.000Z"));
    assert.equal(s.posts.length, 2);
    assert.ok(!(s.posts[1].foldedEnds ?? []).some((e) => e.runId === run(2) && e.status === "completed"), JSON.stringify(s.posts[1].foldedEnds));
  });
});

describe("wake policy: review regressions (round 2)", () => {
  const done1 = completed(1, "2026-10-23T09:00:00.000Z", "2026-10-23T09:01:00.000Z");
  const queued2 = shell({ status: "queued", latestRunId: run(2), latestRunStartedAt: null, latestRunCompletedAt: null });

  it("with holdWhileQueued off, a completion behind a queued follow-up whose delivery fails is tried again", async () => {
    const s = setup({ wake: { CoreBot: { holdWhileQueued: false } } });
    await s.start(running(1, "2026-10-23T09:00:00.000Z"));
    await s.show("2026-10-23T09:01:00.000Z", done1);
    await s.show("2026-10-23T09:01:10.000Z", queued2);
    s.env.failPosts = 1;
    await s.show("2026-10-23T09:01:46.000Z", queued2);
    assert.ok(s.logs.some((l) => l.event === "notify-failed"));
    // Retried on the next pass (once, not again later).
    await s.show("2026-10-23T09:02:46.000Z", queued2);
    assert.deepEqual(s.posts.map((p) => [p.status, p.at]), [["completed", "2026-10-23T09:01:00.000Z"]]);
  });

  it("with holdWhileQueued off, a completion waiting behind a queued follow-up survives a restart", async () => {
    const s = setup({ wake: { CoreBot: { holdWhileQueued: false } } });
    await s.start(running(1, "2026-10-23T09:00:00.000Z"));
    await s.show("2026-10-23T09:01:00.000Z", done1);
    await s.show("2026-10-23T09:01:10.000Z", queued2);
    // The watcher stops (flushing what it gathered) and a new one starts while run 2 is still queued.
    s.core.flushPersist();
    const r = setup({ state: restartState(s.writes.at(-1)), now: "2026-10-23T09:01:20.000Z", wake: { CoreBot: { holdWhileQueued: false } } });
    await r.start(queued2);
    await r.show("2026-10-23T09:01:46.000Z", queued2);
    assert.deepEqual(r.posts.map((p) => [p.status, p.at]), [["completed", "2026-10-23T09:01:00.000Z"]]);
  });

  it("a held completion whose hold gives way to a run queued behind the task is listed in the next wake", async () => {
    const s = setup();
    await s.start(running(1, "2026-10-23T09:00:00.000Z"));
    await s.show("2026-10-23T09:01:00.000Z", completed(1, "2026-10-23T09:00:00.000Z", "2026-10-23T09:01:00.000Z", { pendingBackgroundTasks: [SUBAGENT] }));
    await s.show("2026-10-23T09:02:00.000Z", { ...queued2, pendingBackgroundTasks: [SUBAGENT] });
    await s.show("2026-10-23T09:03:00.000Z", running(3, "2026-10-23T09:03:00.000Z"));
    await s.show("2026-10-23T09:04:00.000Z", completed(3, "2026-10-23T09:03:00.000Z", "2026-10-23T09:04:00.000Z"));
    await s.show("2026-10-23T09:04:46.000Z", completed(3, "2026-10-23T09:03:00.000Z", "2026-10-23T09:04:00.000Z"));
    assert.deepEqual(s.posts.map((p) => [p.status, p.foldedEnds]), [["completed", [{ status: "completed", runId: run(1), at: "2026-10-23T09:01:00.000Z" }]]]);
  });
});

describe("wake policy: review regressions (round 3)", () => {
  it("folded ends not yet told survive a restart (read back through the state store)", async () => {
    const s = setup();
    await s.start(running(1, "2026-10-23T09:00:00.000Z"));
    await s.show("2026-10-23T09:01:00.000Z", completed(1, "2026-10-23T09:00:00.000Z", "2026-10-23T09:01:00.000Z"));
    await s.show("2026-10-23T09:01:30.000Z", running(2, "2026-10-23T09:01:30.000Z"));
    s.core.flushPersist();
    const r = setup({ state: restartState(s.writes.at(-1)), now: "2026-10-23T09:02:00.000Z" });
    await r.start(running(2, "2026-10-23T09:01:30.000Z"));
    await r.show("2026-10-23T09:03:00.000Z", completed(2, "2026-10-23T09:01:30.000Z", "2026-10-23T09:03:00.000Z"));
    await r.show("2026-10-23T09:03:46.000Z", completed(2, "2026-10-23T09:01:30.000Z", "2026-10-23T09:03:00.000Z"));
    assert.deepEqual(r.posts.map((p) => [p.status, p.foldedEnds]), [["completed", [{ status: "completed", runId: run(1), at: "2026-10-23T09:01:00.000Z" }]]]);
  });

  it("a settling wake for a thread no longer tracked is dropped, not sent", async () => {
    const s = setup();
    await s.start(running(1, "2026-10-23T09:00:00.000Z"));
    await s.show("2026-10-23T09:01:00.000Z", completed(1, "2026-10-23T09:00:00.000Z", "2026-10-23T09:01:00.000Z"));
    const queued = shell({ status: "queued", latestRunId: run(2), latestRunStartedAt: null, latestRunCompletedAt: null });
    await s.show("2026-10-23T09:01:10.000Z", queued);
    s.tracked.length = 0;
    await s.show("2026-10-23T09:01:46.000Z", queued);
    assert.deepEqual(s.posts, []);
  });
});
