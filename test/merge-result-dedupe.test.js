// Regression tests for every duplicate merge-result wake path and for folding a succeeded merge into a thread's
// final / completed wake (never when the merge failed). Fake gh and fake clocks only.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import {
  GROKBOT_WEBHOOK_KEY,
  GROKBOT_WEBHOOK_URL,
  OPENBOT_SECRET,
  OPENBOT_URL,
  OTHER_GROKBOT_WEBHOOK_URL,
  OTHER_THREAD_ID,
  THREAD_ID,
} from "./fixtures.js";
import { withHome } from "./cli-env.js";
import { guardChildProcesses } from "./helpers/child-guard.js";
import { fakeGh, makeRepos, prFields, quick } from "./repo-helpers.js";
import { check, fakeCi, HEAD, MERGE_COMMIT, NEW_HEAD, pr, REPO } from "./gh-ci-helpers.js";
import { run as mergeWhenGreen } from "../lib/cli/commands/merge-when-green.js";
import { runMerge } from "../lib/repo/merge.js";
import { claimCliMerge, completeCliMerge, readDeliveredMerges, readPendingMerges } from "../lib/repo/merge-store.js";
import { mergeReportsFor } from "../lib/repo/merge-queue.js";
import { pendingMergesPath } from "../lib/paths.js";
import { deliverWake } from "../lib/notify-send.js";
import { createMergeWatch } from "../lib/watcher/merge-watch.js";
import { createWatcherCore } from "../lib/watcher/core/index.js";
import { pendingWork } from "../lib/backend/t3/pending-work.js";
import { deliveryIdFor } from "../lib/notifiers/openbot-id.js";
import { toWake } from "../lib/wake/format.js";
import { wakeHints } from "../lib/wake/hints.js";
import { getThread, upsertThread } from "../lib/state/thread-store.js";
import { STOP_WAIT_MS } from "../lib/watcher/supervisor.js";

guardChildProcesses();

const BOT = "CoreBot";
const OTHER_BOT = "GuideBot";
const MIN = 60_000;
const SEC = 1_000;
const runId = (id, n) => `run:${id}:ordinal:${n}`;
const flush = async () => {
  for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r));
};
const refusal = async (fn) => {
  try {
    await fn();
  } catch (e) {
    return e;
  }
  assert.fail("expected a refusal");
};

const shell = (id, o = {}) => ({
  id,
  projectId: "proj_1",
  title: `T ${id}`,
  status: "completed",
  latestRunId: runId(id, 1),
  activeRunId: null,
  latestRunRequestedAt: "2026-11-03T08:50:00.000Z",
  latestRunStartedAt: "2026-11-03T08:50:00.000Z",
  latestRunCompletedAt: "2026-11-03T08:59:50.000Z",
  pendingRuntimeRequest: null,
  pendingBackgroundTasks: [],
  settledAt: null,
  ...o,
});
const running = (id, n, startedAt, o = {}) =>
  shell(id, { status: "running", latestRunId: runId(id, n), activeRunId: runId(id, n), latestRunStartedAt: startedAt, latestRunCompletedAt: null, ...o });
const completed = (id, n, startedAt, completedAt, o = {}) => shell(id, { latestRunId: runId(id, n), latestRunStartedAt: startedAt, latestRunCompletedAt: completedAt, ...o });

/** A test world with fake CI, a fake clock, and configurable watcher instances. */
function world({ ci = {}, home } = {}) {
  const dir = home ?? realpathSync(mkdtempSync(path.join(tmpdir(), "gd-mrd-")));
  const gh = fakeCi(ci);
  let now = Date.parse("2026-11-03T09:00:00.000Z");
  const wakes = [];
  const logs = [];
  const settled = [];
  const synced = [];
  const restarts = [];
  const timers = [];
  const alivePids = new Set([process.pid, 1001, 1002]);
  const deps = {
    run: gh.run,
    env: {},
    cwd: dir,
    now: () => now,
    isPidAlive: (pid) => alivePids.has(pid),
    readSettings: () => ({}),
    organizeThread: async ({ thread }) => {
      settled.push(thread);
      return { threadId: thread, action: "settle" };
    },
    sync: async ({ repoPath }) => {
      synced.push(repoPath);
      return { checkout: repoPath, action: "fast-forwarded" };
    },
  };
  const makeWatcher = ({ pid = 1001, deliverImpl, lanes = () => [], canSend = () => true, readConfig, foldWaitMs, mergeHoldMs } = {}) =>
    createMergeWatch(
      {
        log: (event, fields) => logs.push({ event, ...fields }),
        canSend,
        readConfig:
          readConfig ??
          (() => ({ bots: { [BOT]: { url: GROKBOT_WEBHOOK_URL, key: GROKBOT_WEBHOOK_KEY, header: "Authorization" }, [OTHER_BOT]: { url: OTHER_GROKBOT_WEBHOOK_URL, key: GROKBOT_WEBHOOK_KEY, header: "Authorization" } } })),
        deliver:
          deliverImpl ??
          (async (_entry, wake) => {
            wakes.push(wake.payload);
            return { ok: true, attempts: 1 };
          }),
        restart: async () => restarts.push(now),
        lanes,
        later: (ms, fn) => timers.push({ due: now + ms, fn }),
        ...(foldWaitMs !== undefined ? { foldWaitMs } : {}),
        ...(mergeHoldMs !== undefined ? { mergeHoldMs } : {}),
      },
      { ...deps, pid },
    );
  const runDueTimers = async () => {
    for (let i = 0; i < 4; i++) {
      for (const t of timers.splice(0)) {
        if (t.due <= now) t.fn();
        else timers.push(t);
      }
      await flush();
    }
  };
  return {
    home: dir,
    gh,
    deps,
    wakes,
    logs,
    settled,
    synced,
    restarts,
    timers,
    alivePids,
    makeWatcher,
    runDueTimers,
    now: () => now,
    tick: (ms) => (now += ms),
    setNow: (iso) => (now = Date.parse(iso)),
    queue: (values = {}, flags = {}, lists = {}) => mergeWhenGreen({ values: { bot: BOT, pr: "7", repo: REPO, ...values }, flags, lists }, "merge-when-green", deps),
    in: (fn) => withHome(dir, fn),
  };
}

/** Pair a watcher core with a mergeWatch on the same fake clock and wake sink. */
function pairedWorld({ ci = {}, tracked = [{ bot: BOT, threadId: THREAD_ID }], botConfig, wakeConfig, postImpl, fetchResultImpl, wrapRun, syncImpl, deliverImpl, readSettings } = {}) {
  const w = world({ ci });
  if (wrapRun) w.deps.run = wrapRun(w.gh.run);
  if (syncImpl) w.deps.sync = syncImpl;
  const state = { createdAt: "2026-11-03T08:00:00.000Z", threads: {} };
  const settledSection = { threads: {} };
  const bots = botConfig ?? { [BOT]: { url: GROKBOT_WEBHOOK_URL, key: GROKBOT_WEBHOOK_KEY, header: "Authorization" } };
  let core = null;
  const mergeWatch = w.makeWatcher({
    lanes: () => (core ? [{ core }] : []),
    readConfig: () => ({ bots }),
    ...(deliverImpl ? { deliverImpl } : {}),
  });
  core = createWatcherCore({
    pendingWork,
    state,
    baseline: false,
    settled: settledSection,
    persistSettled: () => true,
    persist: () => {},
    readTracked: () => tracked.map((t) => (settledSection.threads[t.threadId] ? { ...t, settled: true, settledAt: settledSection.threads[t.threadId].settledAt } : t)),
    readConfig: () => ({ bots, ...(wakeConfig ? { wake: wakeConfig } : {}) }),
    ...(readSettings ? { readSettings } : {}),
    post:
      postImpl ??
      (async (_e, payload) => {
        w.wakes.push(toWake(payload).payload);
        return { ok: true, status: 200, attempts: 1 };
      }),
    log: (event, fields) => w.logs.push({ event, ...fields }),
    now: () => w.now(),
    later: (ms, fn) => w.timers.push({ due: w.now() + ms, fn }),
    fetchResultProjection: fetchResultImpl ?? (async () => ({ runs: [], visibleTurnItems: [] })),
    headCommit: async () => null,
    recordedPrUrls: (id) => getThread(id)?.prUrls ?? [],
    mergeWake: mergeWatch.forCore,
  });
  let seq = 1;
  const show = async (iso, ...threads) => {
    if (iso) w.setNow(iso);
    if (threads.length) core.applyStreamValues(threads.map((thread) => ({ kind: "thread.updated", sequence: ++seq, thread })));
    for (let i = 0; i < 4; i++) {
      for (const t of w.timers.splice(0)) {
        if (t.due <= w.now()) t.fn();
        else w.timers.push(t);
      }
      await core.evaluate();
      await flush();
    }
  };
  const start = async (...threads) => {
    core.applyHttpSnapshot({
      snapshotSequence: 1,
      threads: threads.map((t) => shell(t.id, { latestRunId: runId(t.id, 0), latestRunStartedAt: "2026-11-03T07:00:00.000Z", latestRunCompletedAt: "2026-11-03T07:10:00.000Z" })),
    });
    await core.evaluate();
    await flush();
    await show(new Date(w.now()).toISOString(), ...threads);
  };
  return { ...w, core, mergeWatch, state, settledSection, show, start };
}

describe("merge-result dedupe across watcher restarts and overlaps", () => {
  it("overlapping watchers during a restart never send two merge-result wakes while delivery is in flight", async () => {
    const w = world({ ci: { checks: [check("build", "pass")], required: ["build"] } });
    await w.in(async () => {
      await w.queue();
      let releaseDeliver;
      let started = false;
      const watcherA = w.makeWatcher({
        pid: 1001,
        deliverImpl: async (_entry, wake) => {
          started = true;
          await new Promise((r) => (releaseDeliver = r));
          w.wakes.push(wake.payload);
          return { ok: true, attempts: 1 };
        },
      });
      const watcherB = w.makeWatcher({ pid: 1002 });

      const passA = watcherA.pass();
      for (let i = 0; i < 200 && !started; i++) await new Promise((r) => setTimeout(r, 2));
      assert.equal(started, true);
      assert.equal(watcherA.delivering(), true);
      assert.equal(readPendingMerges()[`${REPO}#7`].stage, "delivering");

      // Watcher B starts while Watcher A's HTTP POST is still on the wire: must NOT send a second wake.
      await watcherB.pass();
      assert.equal(w.wakes.length, 0);

      releaseDeliver();
      await passA;
      assert.equal(watcherA.delivering(), false);
      assert.equal(w.wakes.length, 1);
      assert.deepEqual(readPendingMerges(), {});
      assert.equal(readDeliveredMerges()[`${REPO}#7`][BOT.toLowerCase()].via, "merge-result");

      // Further passes on Watcher B send nothing.
      await watcherB.pass();
      assert.equal(w.wakes.length, 1);
    });
  });

  it("a watcher killed mid-delivery (after POST went out) does not cause the successor to send a duplicate wake", async () => {
    const w = world({ ci: { checks: [check("build", "pass")], required: ["build"] } });
    await w.in(async () => {
      await w.queue();
      let delivered = false;
      const watcherA = w.makeWatcher({
        pid: 1001,
        deliverImpl: async (_entry, wake) => {
          w.wakes.push(wake.payload);
          delivered = true;
          // Simulated crash / SIGKILL after HTTP POST reached the webhook, before wakeDelivered ran.
          return new Promise(() => {});
        },
      });
      watcherA.pass();
      for (let i = 0; i < 200 && !delivered; i++) await new Promise((r) => setTimeout(r, 2));
      assert.equal(w.wakes.length, 1);
      assert.equal(readPendingMerges()[`${REPO}#7`].stage, "delivering");

      // Watcher A is gone; Watcher B starts and inspects the interrupted delivery.
      w.alivePids.delete(1001);
      const watcherB = w.makeWatcher({ pid: 1002 });
      await watcherB.pass();
      assert.equal(w.wakes.length, 1, "no duplicate wake after crash mid-delivery");
      assert.deepEqual(readPendingMerges(), {});
      assert.ok(w.logs.some((l) => l.event === "merge-wake-interrupted"));
      assert.equal(readDeliveredMerges()[`${REPO}#7`][BOT.toLowerCase()].via, "interrupted");
    });
  });

  it("cooperative stop (exitWhenStopped) waits for an in-flight delivery to finish before exiting", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-stop-deliver-"));
    const pidFile = path.join(dir, "watch.pid.json");
    const lastFile = path.join(dir, "watch.last.json");
    const doneFile = path.join(dir, "delivered.txt");
    const lib = (f) => JSON.stringify(pathToFileURL(path.resolve("lib", f)).href);
    const script = `
      import { writeFileSync } from "node:fs";
      import { exitWhenStopped } from ${lib("watcher/supervisor.js")};
      const pidFile = ${JSON.stringify(pidFile)};
      writeFileSync(pidFile, JSON.stringify({ pid: process.pid, heartbeatAt: new Date().toISOString(), stopCheckMs: 50 }));
      let delivering = true;
      exitWhenStopped({ pidFile, everyMs: 50, canExit: () => !delivering });
      console.log("ready");
      setTimeout(() => {
        writeFileSync(${JSON.stringify(doneFile)}, "recorded");
        delivering = false;
      }, 250);
      setInterval(() => {}, 1000);
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
    const exited = new Promise((r) => child.on("exit", (code, signal) => r({ code, signal })));
    try {
      await new Promise((resolve, reject) => {
        child.stdout.on("data", (d) => String(d).includes("ready") && resolve());
        exited.then(() => reject(new Error("exited early")));
      });
      // Run stopWatcher in its own process so this event loop can reap the child as soon as it exits.
      const stopperScript = `
        import { stopWatcher } from ${lib("watcher/supervisor.js")};
        const t0 = Date.now();
        const r = stopWatcher({ pidFile: ${JSON.stringify(pidFile)}, lastFile: ${JSON.stringify(lastFile)} });
        console.log(JSON.stringify({ r, ms: Date.now() - t0 }));
      `;
      const { r, ms } = await new Promise((resolve, reject) => {
        execFile(process.execPath, ["--input-type=module", "-e", stopperScript], { encoding: "utf8", env: { ...process.env, GROKBOT_DISPATCHER_WATCH_DIR: dir } }, (err, out, serr) => {
          if (err) reject(new Error(`${err.message}\n${serr}`));
          else resolve(JSON.parse(out));
        });
      });
      assert.equal(r.stopped, true);
      assert.ok(ms < STOP_WAIT_MS, `exited cooperatively before kill fallback (${ms} ms)`);
      assert.deepEqual(await exited, { code: 0, signal: null }, "exited cleanly after delivery recorded");
      const { readFileSync } = await import("node:fs");
      assert.equal(readFileSync(doneFile, "utf8"), "recorded", "in-flight delivery finished and recorded before exit");
    } finally {
      child.kill();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("--restart-watcher stops the pass before touching later queued PRs, so the successor delivers each once", async () => {
    const w = world({ ci: { checks: [check("build", "pass")], required: ["build"] } });
    // Support two PRs (#7 and #8) in fake gh.
    const baseRun = w.gh.run;
    const state8 = fakeCi({ pr: pr({ number: 8, url: `https://github.com/${REPO}/pull/8`, headRefName: "feature-8" }), checks: [check("build", "pass")], required: ["build"] });
    w.deps.run = async (cmd, args, opts) => (args.includes("8") ? state8.run(cmd, args, opts) : baseRun(cmd, args, opts));

    await w.in(async () => {
      await w.queue({ pr: "7" }, { "restart-watcher": true });
      await w.queue({ pr: "8" });
      await w.makeWatcher({ pid: 1001 }).pass();
      assert.deepEqual(w.wakes.map((p) => p.merge.pr), [7], "stopped pass after spawning restarter for PR #7");
      assert.equal(w.restarts.length, 1);
      assert.ok(readPendingMerges()[`${REPO}#8`], "PR #8 left untouched for the new watcher");

      await w.makeWatcher({ pid: 1002 }).pass();
      assert.deepEqual(w.wakes.map((p) => p.merge.pr), [7, 8], "successor delivers PR #8 once");
      assert.deepEqual(readPendingMerges(), {});
    });
  });

  it("retries across passes keep a stable `at` timestamp and OpenBot delivery id", async () => {
    const w = world({ ci: { checks: [check("build", "pass")], required: ["build"] } });
    await w.in(async () => {
      await w.queue();
      const seen = [];
      let fail = true;
      const watcher = w.makeWatcher({
        deliverImpl: async (_entry, wake) => {
          seen.push(wake);
          if (fail) return { ok: false, attempts: 4, error: "HTTP 503" };
          w.wakes.push(wake.payload);
          return { ok: true, attempts: 1 };
        },
      });
      await watcher.pass();
      w.tick(2 * MIN);
      fail = false;
      await watcher.pass();
      assert.equal(seen.length, 2);
      assert.equal(seen[0].payload.at, seen[1].payload.at, "stable doneAt across retries");
      assert.equal(deliveryIdFor(seen[0]), deliveryIdFor(seen[1]), "identical OpenBot delivery id");
      assert.equal(w.wakes.length, 1);
    });
  });

  it("an already-delivered merge refuses a stale re-queue, while a failed (not-merged) wake allows re-queuing and merging", async () => {
    const w = world({ ci: { checks: [check("build", "pending")], required: ["build"] } });
    await w.in(async () => {
      await w.queue({ timeout: "5" });
      const watcher = w.makeWatcher();
      w.tick(6 * MIN);
      await watcher.pass();
      assert.equal(w.wakes.length, 1);
      assert.deepEqual([w.wakes[0].merge.outcome, w.wakes[0].merge.reason], ["not-merged", "timeout"]);

      // Re-queuing after a failure works and merges once checks pass.
      w.gh.state.checks = [check("build", "pass")];
      const requeued = await w.queue();
      assert.equal(requeued.queued, true);
      await watcher.pass();
      assert.equal(w.wakes.length, 2);
      assert.equal(w.wakes[1].merge.outcome, "merged");

      // Even if a stale gh read still showed OPEN, re-queuing an already-delivered merge is refused.
      w.gh.state.pr = pr({ state: "OPEN" });
      const err = await refusal(() => w.queue());
      assert.equal(err.code, "pr-not-open");
    });
  });
});

describe("merge CLI and merge-when-green both noticing the same merge", () => {
  it("running `merge` for the same bot drops the queued merge-when-green entry and prevents a duplicate merge-result wake", async () => {
    const r = makeRepos();
    let mergedYet = false;
    const prView = () =>
      prFields(r.head, {
        url: `https://github.com/${REPO}/pull/7`,
        ...(mergedYet ? { state: "MERGED", mergeCommit: { oid: MERGE_COMMIT }, mergedAt: "2026-11-03T09:01:00Z" } : {}),
      });
    const gh = fakeGh(prView, { onMerge: () => ((mergedYet = true), { code: 0 }) });
    const ci = fakeCi({ pr: pr({ headRefOid: r.head }), checks: [check("build", "pending")], required: ["build"] });
    const w = world({ home: r.home });
    // Queue via merge-when-green using fakeCi; merge via runMerge using fakeGh.
    w.deps.run = async (cmd, args, opts) => {
      if (cmd === "gh" && args[0] === "pr" && args[1] === "checks") return ci.run(cmd, args, opts);
      return gh.run(cmd, args, opts);
    };

    await w.in(async () => {
      await w.queue();
      assert.equal(readPendingMerges()[`${REPO}#7`].stage, "waiting");

      // The same bot runs `merge` directly and lands PR #7.
      const out = await runMerge({ bot: BOT, pr: 7, repoPath: r.app }, { ...quick, run: gh.run, env: {}, cwd: r.root, now: w.deps.now });
      assert.equal(out.merged, true);
      assert.deepEqual(readPendingMerges(), {}, "queued entry cleared once CLI merge landed");
      assert.equal(readDeliveredMerges()[`${REPO}#7`][BOT.toLowerCase()].via, "cli-merge");

      // Watcher passes after the merge send zero duplicate wakes and do not re-settle or re-sync.
      await w.makeWatcher().pass();
      assert.equal(w.wakes.length, 0);
      assert.deepEqual(w.settled, []);
      assert.deepEqual(w.synced, []);
    });
  });

  it("if `merge` lands while merge-watch is already mid-checkMerge, merge-watch sends no duplicate wake", async () => {
    const r = makeRepos();
    let mergedYet = false;
    const gh = fakeGh(
      () => prFields(r.head, { url: `https://github.com/${REPO}/pull/7`, ...(mergedYet ? { state: "MERGED", mergeCommit: { oid: MERGE_COMMIT } } : {}) }),
      { onMerge: () => ((mergedYet = true), { code: 0 }) },
    );
    const ci = fakeCi({ pr: pr({ headRefOid: r.head }), checks: [check("build", "pending")], required: ["build"] });
    const w = world({ home: r.home });
    let raced = false;
    w.deps.run = async (cmd, args, opts) => {
      if (cmd === "gh" && args[0] === "pr" && args[1] === "checks") {
        // Simulate `merge` CLI landing the PR right while merge-watch is polling checks!
        if (!raced) {
          raced = true;
          await runMerge({ bot: BOT, pr: 7, repoPath: r.app }, { ...quick, run: gh.run, env: {}, cwd: r.root, now: w.deps.now });
          ci.state.pr = pr({ headRefOid: r.head, state: "MERGED", mergeCommit: { oid: MERGE_COMMIT } });
        }
        return ci.run(cmd, args, opts);
      }
      return ci.run(cmd, args, opts);
    };

    await w.in(async () => {
      await w.queue();
      await w.makeWatcher().pass();
      assert.equal(raced, true);
      assert.equal(w.wakes.length, 0, "no duplicate wake after concurrent CLI merge");
      assert.deepEqual(readPendingMerges(), {});
    });
  });

  it("a failed `merge` CLI releases its claim so merge-when-green still merges once checks pass", async () => {
    const r = makeRepos();
    const gh = fakeGh(() => prFields(r.head, { url: `https://github.com/${REPO}/pull/7` }), {
      onMerge: () => ({ code: 1, stderr: "required status check pending" }),
    });
    const w = world({ home: r.home, ci: { pr: pr({ headRefOid: r.head }), checks: [check("build", "pending")], required: ["build"] } });
    await w.in(async () => {
      await w.queue();
      const err = await refusal(() => runMerge({ bot: BOT, pr: 7, repoPath: r.app }, { ...quick, run: gh.run, env: {}, cwd: r.root, now: w.deps.now }));
      assert.equal(err.code, "merge-failed");
      assert.match(err.hint, /^`pr-status --pr <n> --bot <id> --repo-path <path>` shows the PR's state and checks;/);
      assert.equal(readPendingMerges()[`${REPO}#7`].stage, "waiting", "claim released back to waiting");

      w.gh.state.checks = [check("build", "pass")];
      await w.makeWatcher().pass();
      assert.equal(w.wakes.length, 1);
      assert.equal(w.wakes[0].merge.outcome, "merged");
    });
  });

  it("another bot running `merge` still leaves the queueing bot's one merge-result wake intact", async () => {
    const r = makeRepos();
    let mergedYet = false;
    const gh = fakeGh(
      () => prFields(r.head, { url: `https://github.com/${REPO}/pull/7`, ...(mergedYet ? { state: "MERGED", mergeCommit: { oid: MERGE_COMMIT } } : {}) }),
      { onMerge: () => ((mergedYet = true), { code: 0 }) },
    );
    const w = world({ home: r.home, ci: { pr: pr({ headRefOid: r.head }), checks: [check("build", "pending")], required: ["build"] } });
    await w.in(async () => {
      await w.queue(); // queued by CoreBot
      const out = await runMerge({ bot: OTHER_BOT, pr: 7, repoPath: r.app }, { ...quick, run: gh.run, env: {}, cwd: r.root, now: w.deps.now });
      assert.equal(out.merged, true);
      w.gh.state.pr = pr({ headRefOid: r.head, state: "MERGED", mergeCommit: { oid: MERGE_COMMIT } });
      await w.makeWatcher().pass();
      assert.equal(w.wakes.length, 1);
      assert.deepEqual([w.wakes[0].bot, w.wakes[0].merge.outcome], [BOT, "merged"]);
    });
  });
});

describe("folding succeeded merges into a thread's final/completed wake (and never folding failed merges)", () => {
  it("folds a succeeded merge into the owning thread's final completed wake when T3 settles it on merge, instead of sending two wakes", async () => {
    const w = pairedWorld({ ci: { checks: [check("build", "pass")], required: ["build"] } });
    await w.in(async () => {
      upsertThread({ bot: BOT, threadId: THREAD_ID, backend: "t3", worktreePath: path.join(w.home, "wt"), branch: "feature", prUrls: [pr().url] });
      await w.start(running(THREAD_ID, 1, "2026-11-03T08:50:00.000Z"));
      // Turn 1 ends and sits in its 45 s settle window (unwoken).
      await w.show("2026-11-03T09:00:00.000Z", completed(THREAD_ID, 1, "2026-11-03T08:50:00.000Z", "2026-11-03T08:59:59.000Z"));
      assert.equal(w.wakes.length, 0);

      await w.queue({}, { "restart-watcher": true });
      await w.mergeWatch.pass();
      // Merge finished; merge-watch saw the thread has an unwoken turn and deferred standalone merge-result.
      assert.equal(w.wakes.length, 0, "waiting for the thread's final wake to fold it");

      // T3 settles the thread on merge: ONE combined final completed wake goes out with `merge` folded in!
      await w.show("2026-11-03T09:00:02.000Z", completed(THREAD_ID, 1, "2026-11-03T08:50:00.000Z", "2026-11-03T08:59:59.000Z", { settledAt: "2026-11-03T09:00:01.000Z" }));
      assert.equal(w.wakes.length, 1, "exactly one combined wake");
      const p = w.wakes[0];
      assert.deepEqual([p.threadId, p.status, p.final], [THREAD_ID, "completed", true]);
      assert.deepEqual([p.merge.outcome, p.merge.pr, p.merge.mergeCommit], ["merged", 7, MERGE_COMMIT]);
      assert.match(p.next, /^merged:/);
      assert.equal(w.restarts.length, 1, "--restart-watcher still runs after the folded wake lands");
      assert.deepEqual(readPendingMerges(), {});
      assert.equal(readDeliveredMerges()[`${REPO}#7`][BOT.toLowerCase()].via, "folded-wake");

      // Advancing clock past foldWaitMs and re-running passes sends nothing more.
      w.tick(MIN);
      await w.runDueTimers();
      await w.mergeWatch.pass();
      assert.equal(w.wakes.length, 1);
    });
  });

  it("when T3 settles the thread on merge BEFORE merge-watch's 60 s poll, core kicks merge-watch and folds the merge into the final wake", async () => {
    const w = pairedWorld({ ci: { checks: [check("build", "pending")], required: ["build"] } });
    await w.in(async () => {
      upsertThread({ bot: BOT, threadId: THREAD_ID, backend: "t3", worktreePath: path.join(w.home, "wt"), branch: "feature", prUrls: [pr().url] });
      await w.start(running(THREAD_ID, 1, "2026-11-03T08:50:00.000Z"));
      await w.show("2026-11-03T09:00:00.000Z", completed(THREAD_ID, 1, "2026-11-03T08:50:00.000Z", "2026-11-03T08:59:59.000Z"));
      await w.queue();
      assert.equal(readPendingMerges()[`${REPO}#7`].stage, "waiting");

      // PR merges on GitHub and T3 settles the thread immediately, before merge-watch's next poll!
      w.gh.state.pr = pr({ state: "MERGED", mergeCommit: { oid: MERGE_COMMIT }, mergedAt: "2026-11-03T09:00:05.000Z" });
      await w.show("2026-11-03T09:00:06.000Z", completed(THREAD_ID, 1, "2026-11-03T08:50:00.000Z", "2026-11-03T08:59:59.000Z", { settledAt: "2026-11-03T09:00:05.500Z" }));

      assert.equal(w.wakes.length, 1, "exactly one combined wake, not final + merge-result");
      assert.deepEqual([w.wakes[0].status, w.wakes[0].final, w.wakes[0].merge?.outcome], ["completed", true, "merged"]);
      await w.mergeWatch.pass();
      assert.equal(w.wakes.length, 1);
    });
  });

  it("when T3 settles the thread while merge-watch is mid-merging, core waits for finishMerge and folds it into one final wake", async () => {
    let releaseMerge;
    let mergeStarted = false;
    const w = pairedWorld({
      ci: { checks: [check("build", "pass")], required: ["build"] },
      wrapRun: (realRun) => async (cmd, args, opts) => {
        if (cmd === "gh" && args[0] === "pr" && args[1] === "merge") {
          mergeStarted = true;
          await new Promise((r) => (releaseMerge = r));
        }
        return realRun(cmd, args, opts);
      },
    });

    await w.in(async () => {
      upsertThread({ bot: BOT, threadId: THREAD_ID, backend: "t3", worktreePath: path.join(w.home, "wt"), branch: "feature", prUrls: [pr().url] });
      await w.start(running(THREAD_ID, 1, "2026-11-03T08:50:00.000Z"));
      await w.show("2026-11-03T09:00:00.000Z", completed(THREAD_ID, 1, "2026-11-03T08:50:00.000Z", "2026-11-03T08:59:59.000Z"));
      await w.queue();

      const merging = w.mergeWatch.pass();
      for (let i = 0; i < 200 && !mergeStarted; i++) await new Promise((r) => setTimeout(r, 2));
      assert.equal(readPendingMerges()[`${REPO}#7`].stage, "merging");

      // T3 settles the thread while `gh pr merge` is still finishing.
      await w.show("2026-11-03T09:00:02.000Z", completed(THREAD_ID, 1, "2026-11-03T08:50:00.000Z", "2026-11-03T08:59:59.000Z", { settledAt: "2026-11-03T09:00:01.500Z" }));
      assert.equal(w.wakes.length, 0, "final wake held while merge is in progress");

      releaseMerge();
      await merging;
      await flush();
      assert.equal(w.wakes.length, 1, "single combined wake once merge finishes");
      assert.deepEqual([w.wakes[0].status, w.wakes[0].final, w.wakes[0].merge?.outcome], ["completed", true, "merged"]);
    });
  });

  it("folds into a project-root T3 thread (excluded from finishMerge's settle list) via ownerThreads", async () => {
    const w = pairedWorld({ ci: { checks: [check("build", "pass")], required: ["build"] } });
    await w.in(async () => {
      // No worktreePath: T3 settles this thread itself on merge, so `pending.threads` is [].
      upsertThread({ bot: BOT, threadId: THREAD_ID, backend: "t3", branch: "feature", prUrls: [pr().url] });
      await w.start(running(THREAD_ID, 1, "2026-11-03T08:50:00.000Z"));
      await w.show("2026-11-03T09:00:00.000Z", completed(THREAD_ID, 1, "2026-11-03T08:50:00.000Z", "2026-11-03T08:59:59.000Z"));
      const q = await w.queue();
      assert.deepEqual(q.pending.threads, []);

      await w.mergeWatch.pass();
      assert.equal(w.wakes.length, 0, "still recognized owning project-root thread and deferred");
      await w.show("2026-11-03T09:00:02.000Z", completed(THREAD_ID, 1, "2026-11-03T08:50:00.000Z", "2026-11-03T08:59:59.000Z", { settledAt: "2026-11-03T09:00:01.000Z" }));
      assert.equal(w.wakes.length, 1);
      assert.deepEqual([w.wakes[0].status, w.wakes[0].final, w.wakes[0].merge?.outcome], ["completed", true, "merged"]);
    });
  });

  it("if a thread settles manually while its PR is still OPEN, core checks once, sends the final wake without merge, and merge-watch sends merge-result later", async () => {
    const w = pairedWorld({ ci: { checks: [check("build", "pending")], required: ["build"] } });
    await w.in(async () => {
      upsertThread({ bot: BOT, threadId: THREAD_ID, backend: "t3", worktreePath: path.join(w.home, "wt"), branch: "feature", prUrls: [pr().url] });
      await w.start(running(THREAD_ID, 1, "2026-11-03T08:50:00.000Z"));
      await w.show("2026-11-03T09:00:00.000Z", completed(THREAD_ID, 1, "2026-11-03T08:50:00.000Z", "2026-11-03T08:59:59.000Z"));
      await w.queue();

      // Thread settled manually while PR is still OPEN with pending checks.
      await w.show("2026-11-03T09:00:05.000Z", completed(THREAD_ID, 1, "2026-11-03T08:50:00.000Z", "2026-11-03T08:59:59.000Z", { settledAt: "2026-11-03T09:00:04.000Z" }));
      assert.equal(w.wakes.length, 1, "final wake sent without looping");
      assert.deepEqual([w.wakes[0].status, w.wakes[0].final, w.wakes[0].merge], ["completed", true, undefined]);

      // Later CI passes and the PR merges -> standalone merge-result wake goes out once.
      w.gh.state.checks = [check("build", "pass")];
      w.tick(MIN);
      await w.mergeWatch.pass();
      assert.equal(w.wakes.length, 2);
      assert.deepEqual([w.wakes[1].status, w.wakes[1].merge.outcome], ["merge-result", "merged"]);
    });
  });

  it("when the owning thread already delivered its last turn wake, merge-watch sends one standalone merge-result immediately", async () => {
    const w = pairedWorld({ ci: { checks: [check("build", "pass")], required: ["build"] } });
    await w.in(async () => {
      upsertThread({ bot: BOT, threadId: THREAD_ID, backend: "t3", worktreePath: path.join(w.home, "wt"), branch: "feature", prUrls: [pr().url] });
      await w.start(running(THREAD_ID, 1, "2026-11-03T08:50:00.000Z"));
      await w.show("2026-11-03T09:00:00.000Z", completed(THREAD_ID, 1, "2026-11-03T08:50:00.000Z", "2026-11-03T08:59:59.000Z"));
      // Past the 45 s settle window: the bot already received turn 1's completed wake.
      await w.show("2026-11-03T09:01:00.000Z");
      assert.equal(w.wakes.length, 1);
      assert.equal(w.wakes[0].status, "completed");

      await w.queue();
      await w.mergeWatch.pass();
      assert.equal(w.wakes.length, 2, "standalone merge-result sent immediately with no delay");
      assert.deepEqual([w.wakes[1].status, w.wakes[1].merge.outcome], ["merge-result", "merged"]);
    });
  });

  it("mergeReportsFor: the merges of the thread (or its PR) the bot was told of, for that bot only", async () => {
    const w = world();
    await w.in(async () => {
      const prUrls = [pr().url];
      const ask = (o) => mergeReportsFor({ threadId: THREAD_ID, bot: BOT, prUrls, ...o }, w.deps);
      assert.deepEqual(ask(), []);
      w.setNow("2026-11-03T09:05:00.000Z");
      completeCliMerge({ repo: REPO, pr: 7, bot: BOT, mergedAt: "2026-11-03T09:04:59.000Z", threads: [THREAD_ID] }, w.deps);
      const told = [{ at: "2026-11-03T09:05:00.000Z", mergedAt: "2026-11-03T09:04:59.000Z" }];
      assert.deepEqual(ask(), told);
      assert.deepEqual(ask({ prUrls: [] }), told, "found by the thread it settled");
      assert.deepEqual(ask({ bot: OTHER_BOT }), []);
      assert.deepEqual(ask({ threadId: OTHER_THREAD_ID, prUrls: [] }), []);
      // A delivery not known to have landed doesn't count. The store has no call that records one without a whole merge
      // and a failed POST behind it, so the record is rewritten in the file here.
      const file = JSON.parse(readFileSync(pendingMergesPath(), "utf8"));
      for (const via of ["interrupted", "folded-uncertain", "uncertain"]) {
        file.delivered[`${REPO.toLowerCase()}#7`][BOT.toLowerCase()].via = via;
        writeFileSync(pendingMergesPath(), JSON.stringify(file));
        assert.deepEqual(ask(), [], via);
      }
    });
  });

  it("a merge that lands while the last turn runs settles the thread with its merge-result already out: no final wake after it", async () => {
    const w = pairedWorld({ ci: { checks: [check("build", "pass")], required: ["build"] } });
    await w.in(async () => {
      upsertThread({ bot: BOT, threadId: THREAD_ID, backend: "t3", worktreePath: path.join(w.home, "wt"), branch: "feature", prUrls: [pr().url] });
      await w.start(running(THREAD_ID, 1, "2026-11-03T08:50:00.000Z"));
      await w.show("2026-11-03T09:00:00.000Z", completed(THREAD_ID, 1, "2026-11-03T08:50:00.000Z", "2026-11-03T08:59:59.000Z"));
      await w.show("2026-11-03T09:01:00.000Z");
      await w.show("2026-11-03T09:59:31.000Z", running(THREAD_ID, 2, "2026-11-03T09:59:30.000Z"));
      // The turn is going, so nothing folds the merge (GitHub merges it at 10:00): its merge-result goes out alone, and
      // T3 settles the thread on it.
      await w.queue();
      w.setNow("2026-11-03T10:00:00.000Z");
      await w.mergeWatch.pass();
      assert.deepEqual(w.wakes.map((p) => p.status), ["completed", "merge-result"]);
      await w.show("2026-11-03T10:00:02.000Z", running(THREAD_ID, 2, "2026-11-03T09:59:30.000Z", { settledAt: "2026-11-03T10:00:01.000Z" }));
      // The turn ends 15 s after that settle: within the window of a thread settling itself, but the merge settled it.
      await w.show("2026-11-03T10:00:17.000Z", completed(THREAD_ID, 2, "2026-11-03T09:59:30.000Z", "2026-11-03T10:00:16.000Z", { settledAt: "2026-11-03T10:00:01.000Z" }));
      await w.show("2026-11-03T10:05:00.000Z");
      assert.deepEqual(w.wakes.map((p) => p.status), ["completed", "merge-result"]);
      assert.ok(w.logs.some((l) => l.event === "skip-settled-final"));
    });
  });

  it("never folds a failed merge (`not-merged`) into a thread's final wake: both wakes go out separately", async () => {
    // settledFinal send: the final wake goes out once the merge's own wake is delivered (the default drops it then).
    const w = pairedWorld({ ci: { checks: [check("build", "fail", { job: 201 })], required: ["build"] }, wakeConfig: { [BOT]: { settledFinal: "send" } } });
    await w.in(async () => {
      upsertThread({ bot: BOT, threadId: THREAD_ID, backend: "t3", worktreePath: path.join(w.home, "wt"), branch: "feature", prUrls: [pr().url] });
      await w.start(running(THREAD_ID, 1, "2026-11-03T08:50:00.000Z"));
      await w.show("2026-11-03T09:00:00.000Z", completed(THREAD_ID, 1, "2026-11-03T08:50:00.000Z", "2026-11-03T08:59:59.000Z"));
      await w.queue();

      // Merge fails (`checks-failed`) AND thread settles at the same time.
      await w.mergeWatch.pass();
      await w.show("2026-11-03T09:00:02.000Z", completed(THREAD_ID, 1, "2026-11-03T08:50:00.000Z", "2026-11-03T08:59:59.000Z", { settledAt: "2026-11-03T09:00:01.000Z" }));

      assert.equal(w.wakes.length, 2, "failed merge is sent separately, never folded");
      const mergeWake = w.wakes.find((p) => p.status === "merge-result");
      const finalWake = w.wakes.find((p) => p.status === "completed");
      assert.deepEqual([mergeWake.merge.outcome, mergeWake.merge.reason], ["not-merged", "checks-failed"]);
      assert.deepEqual([finalWake.final, finalWake.merge], [true, undefined]);
    });
  });

  it("folds into a completed wake already in flight (inside withResult) rather than sending two wakes", async () => {
    let releaseResult;
    let fetching = false;
    const w = pairedWorld({
      ci: { checks: [check("build", "pass")], required: ["build"] },
      fetchResultImpl: async () => {
        fetching = true;
        await new Promise((r) => (releaseResult = r));
        return { runs: [], visibleTurnItems: [] };
      },
    });
    await w.in(async () => {
      upsertThread({ bot: BOT, threadId: THREAD_ID, backend: "t3", worktreePath: path.join(w.home, "wt"), branch: "feature", prUrls: [pr().url] });
      await w.start(running(THREAD_ID, 1, "2026-11-03T08:50:00.000Z"));
      await w.show("2026-11-03T09:00:00.000Z", completed(THREAD_ID, 1, "2026-11-03T08:50:00.000Z", "2026-11-03T08:59:59.000Z"));
      await w.queue();

      // Advance past settle window so completed wake enters `deliver()` and pauses inside `withResult()`.
      w.setNow("2026-11-03T09:01:00.000Z");
      for (const t of w.timers.splice(0)) if (t.due <= w.now()) t.fn();
      const evalPromise = w.core.evaluate();
      for (let i = 0; i < 200 && !fetching; i++) await new Promise((r) => setTimeout(r, 2));
      assert.equal(fetching, true);

      // PR merges while the completed wake is in flight: merge-watch defers, then postNow folds it!
      await w.mergeWatch.pass();
      assert.equal(w.wakes.length, 0);
      releaseResult();
      await evalPromise;
      await flush();

      assert.equal(w.wakes.length, 1);
      assert.deepEqual([w.wakes[0].status, w.wakes[0].merge?.outcome], ["completed", "merged"]);
      assert.deepEqual(readPendingMerges(), {});
    });
  });

  it("if a folded wake POST fails transiently, the merge is released back to `done` and delivered cleanly", async () => {
    let failFirst = true;
    const sent = [];
    const w = pairedWorld({
      ci: { checks: [check("build", "pass")], required: ["build"] },
      postImpl: async (_e, payload) => {
        if (failFirst) {
          failFirst = false;
          return { ok: false, status: 503, attempts: 4, error: "HTTP 503" };
        }
        sent.push(toWake(payload).payload);
        return { ok: true, status: 200, attempts: 1 };
      },
    });
    await w.in(async () => {
      upsertThread({ bot: BOT, threadId: THREAD_ID, backend: "t3", worktreePath: path.join(w.home, "wt"), branch: "feature", prUrls: [pr().url] });
      await w.start(running(THREAD_ID, 1, "2026-11-03T08:50:00.000Z"));
      await w.show("2026-11-03T09:00:00.000Z", completed(THREAD_ID, 1, "2026-11-03T08:50:00.000Z", "2026-11-03T08:59:59.000Z"));
      await w.queue();
      await w.mergeWatch.pass();

      // First delivery of the folded final wake fails transiently -> merge released back to `done` -> second attempt succeeds!
      await w.show("2026-11-03T09:00:02.000Z", completed(THREAD_ID, 1, "2026-11-03T08:50:00.000Z", "2026-11-03T08:59:59.000Z", { settledAt: "2026-11-03T09:00:01.000Z" }));
      await flush();
      assert.equal(sent.length, 1);
      assert.deepEqual([sent[0].status, sent[0].final, sent[0].merge?.outcome], ["completed", true, "merged"]);
      assert.equal(w.wakes.length, 0, "no extra standalone merge-result wake");
      assert.deepEqual(readPendingMerges(), {});
    });
  });

  it("wakeHints reports a merged next hint when a completed wake carries a folded merge block", () => {
    const hints = wakeHints({
      status: "completed",
      final: true,
      result: { lastMessage: { text: "PR ready.", truncated: false }, pr: { state: "MERGED" } },
      merge: { outcome: "merged", pr: 7, repo: REPO },
    });
    assert.deepEqual({ ...hints, readNote: undefined }, { readNeeded: false, readNote: undefined, next: "merged: tell the user, launch the next task" });
    assert.match(hints.readNote, /^Complete: .*No read is needed\.$/);
  });

  // ── Codex Review Round 1 regressions ──────────────────────────────────────────────────────────────────────────────

  it("GrokBot webhook that accepts a merge wake then loses the response gets at most one POST (no retry duplicate)", async () => {
    const w = world({ ci: { checks: [check("build", "pass")], required: ["build"] } });
    await w.in(async () => {
      await w.queue();
      let postCount = 0;
      const watcher = w.makeWatcher({
        deliverImpl: (entry, wake, opts) =>
          deliverWake(entry, wake, {
            ...opts,
            sleep: async () => {},
            fetch: async () => {
              postCount++;
              throw new TypeError("fetch failed");
            },
          }),
      });
      await watcher.pass();
      assert.equal(postCount, 1, "at-most-once: never retries a lost response on a non-deduping connector");
      assert.deepEqual(readPendingMerges(), {}, "entry dropped instead of retrying on next pass");
      assert.equal(readDeliveredMerges()[`${REPO}#7`][BOT.toLowerCase()].via, "uncertain");
      assert.ok(w.logs.some((l) => l.event === "merge-wake-uncertain"));

      await watcher.pass();
      assert.equal(postCount, 1, "later pass sends nothing");
    });
  });

  it("OpenBot folded wake whose responses time out does not release the merge to send a standalone wake with a different delivery ID", async () => {
    let foldedPosts = 0;
    const standalonePosts = [];
    const w = pairedWorld({
      ci: { checks: [check("build", "pass")], required: ["build"] },
      botConfig: { [BOT]: { type: "openbot", url: OPENBOT_URL, secret: OPENBOT_SECRET } },
      postImpl: (entry, payload, opts) =>
        deliverWake(entry, toWake(payload), {
          ...opts,
          retryDelaysMs: [1],
          sleep: async () => {},
          fetch: async () => {
            foldedPosts++;
            const err = new Error("timeout");
            err.name = "TimeoutError";
            throw err;
          },
        }),
      deliverImpl: async (_entry, wake) => {
        standalonePosts.push(wake.payload);
        return { ok: true, attempts: 1 };
      },
    });
    await w.in(async () => {
      upsertThread({ bot: BOT, threadId: THREAD_ID, backend: "t3", worktreePath: path.join(w.home, "wt"), branch: "feature", prUrls: [pr().url] });
      await w.start(running(THREAD_ID, 1, "2026-11-03T08:50:00.000Z"));
      await w.show("2026-11-03T09:00:00.000Z", completed(THREAD_ID, 1, "2026-11-03T08:50:00.000Z", "2026-11-03T08:59:59.000Z"));
      await w.queue();
      await w.mergeWatch.pass();

      await w.show("2026-11-03T09:00:02.000Z", completed(THREAD_ID, 1, "2026-11-03T08:50:00.000Z", "2026-11-03T08:59:59.000Z", { settledAt: "2026-11-03T09:00:01.000Z" }));
      await flush();
      assert.ok(foldedPosts >= 1, "folded wake was attempted");
      assert.equal(standalonePosts.length, 0, "never falls back to standalone merge-result after an uncertain folded POST");
      assert.deepEqual(readPendingMerges(), {});
      assert.equal(readDeliveredMerges()[`${REPO}#7`][BOT.toLowerCase()].via, "folded-uncertain");

      await w.mergeWatch.pass();
      assert.equal(standalonePosts.length, 0);
    });
  });

  it("CLI `merge` refuses with merge-already-pending when the watcher has already entered `merging`", async () => {
    const r = makeRepos();
    const w = world({ ci: { checks: [check("build", "pass")], required: ["build"], pr: pr({ headRefOid: r.head, headRefName: "feature" }) } });
    try {
      await w.in(async () => {
        await w.queue({ repo: REPO });
        let releaseMerge;
        let merging = false;
        const baseRun = w.deps.run;
        w.deps.run = async (cmd, args, opts) => {
          if (cmd === "gh" && args[0] === "pr" && args[1] === "merge") {
            merging = true;
            await new Promise((res) => (releaseMerge = res));
          }
          return baseRun(cmd, args, opts);
        };
        const watcher = w.makeWatcher({ pid: 1001 });
        const passPromise = watcher.pass();
        for (let i = 0; i < 200 && !merging; i++) await new Promise((res) => setTimeout(res, 2));
        assert.equal(merging, true);
        assert.equal(readPendingMerges()[`${REPO}#7`].stage, "merging");

        // CLI `merge` runs while watcher owns `merging`: must refuse before calling `gh pr merge`.
        let cliMerged = false;
        const cliGh = fakeGh(prFields(r.head, { number: 7, url: pr().url, headRefName: "feature" }), {
          onMerge: () => ((cliMerged = true), { code: 0 }),
        });
        const err = await refusal(() => runMerge({ bot: BOT, pr: 7, repoPath: r.app }, { ...quick, run: cliGh.run, env: {}, cwd: r.root, now: w.deps.now }));
        assert.equal(err.code, "merge-already-pending");
        assert.equal(cliMerged, false, "CLI never invoked gh pr merge");

        releaseMerge();
        await passPromise;
        assert.equal(w.wakes.length, 1, "only the watcher's single wake went out");
      });
    } finally {
      rmSync(r.root, { recursive: true, force: true });
    }
  });

  it("keeps a settled thread's final wake held through a slow `--sync` (> 30 s) so it still folds the merge", async () => {
    let releaseSync;
    let syncing = false;
    const w = pairedWorld({
      ci: { checks: [check("build", "pass")], required: ["build"] },
      syncImpl: async ({ repoPath }) => {
        syncing = true;
        await new Promise((res) => (releaseSync = res));
        return { checkout: repoPath, action: "fast-forwarded" };
      },
    });
    await w.in(async () => {
      upsertThread({ bot: BOT, threadId: THREAD_ID, backend: "t3", worktreePath: path.join(w.home, "wt"), branch: "feature", prUrls: [pr().url] });
      await w.start(running(THREAD_ID, 1, "2026-11-03T08:50:00.000Z"));
      await w.show("2026-11-03T09:00:00.000Z", completed(THREAD_ID, 1, "2026-11-03T08:50:00.000Z", "2026-11-03T08:59:59.000Z"));
      await w.queue({}, {}, { sync: [path.join(w.home, "main-checkout")] });

      const passPromise = w.mergeWatch.pass();
      for (let i = 0; i < 200 && !syncing; i++) await new Promise((res) => setTimeout(res, 2));
      assert.equal(syncing, true);
      assert.equal(readPendingMerges()[`${REPO}#7`].stage, "finishing");

      // T3 settles the thread immediately, then 35 seconds pass while `--sync` is still running (> 30 s mergeHoldMs).
      await w.show("2026-11-03T09:00:01.000Z", completed(THREAD_ID, 1, "2026-11-03T08:50:00.000Z", "2026-11-03T08:59:59.000Z", { settledAt: "2026-11-03T09:00:01.000Z" }));
      await w.show("2026-11-03T09:00:36.000Z");
      assert.equal(w.wakes.length, 0, "final wake stays held while confirmed merge is actively finishing");

      releaseSync();
      await passPromise;
      await flush();

      assert.equal(w.wakes.length, 1, "still folded into a single final wake after slow sync");
      assert.deepEqual([w.wakes[0].status, w.wakes[0].final, w.wakes[0].merge?.outcome], ["completed", true, "merged"]);
    });
  });

  it("keeps merge-watch waiting past 15 s when the core still has a completed wake pending in its 45 s settle window", async () => {
    const w = pairedWorld({ ci: { checks: [check("build", "pass")], required: ["build"] } });
    await w.in(async () => {
      upsertThread({ bot: BOT, threadId: THREAD_ID, backend: "t3", worktreePath: path.join(w.home, "wt"), branch: "feature", prUrls: [pr().url] });
      await w.start(running(THREAD_ID, 1, "2026-11-03T08:50:00.000Z"));
      await w.show("2026-11-03T09:00:00.000Z", completed(THREAD_ID, 1, "2026-11-03T08:50:00.000Z", "2026-11-03T08:59:59.000Z"));
      await w.queue();

      // Merge finishes at 09:00:00 while turn 1 is in its 45 s settle window.
      await w.mergeWatch.pass();
      assert.equal(w.wakes.length, 0);

      // 20 seconds later (> 15 s foldWaitMs), settle window is STILL active: merge-watch must NOT send standalone!
      await w.show("2026-11-03T09:00:20.000Z");
      await w.mergeWatch.pass();
      assert.equal(w.wakes.length, 0, "still waiting for the core's pending completed wake");

      // At 09:00:50 (past the 45 s settle window), the completed wake fires and folds the merge into itself.
      await w.show("2026-11-03T09:00:50.000Z");
      await flush();
      assert.equal(w.wakes.length, 1, "single folded completed wake, no standalone duplicate");
      assert.deepEqual([w.wakes[0].status, w.wakes[0].merge?.outcome], ["completed", "merged"]);
    });
  });

  it("omits a folded merge block from unread re-sends of an unsettled thread's completed wake", async () => {
    const w = pairedWorld({
      ci: { checks: [check("build", "pass")], required: ["build"] },
      wakeConfig: { [BOT]: { resend: "all" } },
    });
    await w.in(async () => {
      upsertThread({ bot: BOT, threadId: THREAD_ID, backend: "t3", worktreePath: path.join(w.home, "wt"), branch: "feature", prUrls: [pr().url] });
      await w.start(running(THREAD_ID, 1, "2026-11-03T08:50:00.000Z"));
      await w.show("2026-11-03T09:00:00.000Z", completed(THREAD_ID, 1, "2026-11-03T08:50:00.000Z", "2026-11-03T08:59:59.000Z"));
      await w.queue();
      await w.mergeWatch.pass();

      // First completed wake (unsettled thread, past 45 s settle window) folds the merge block.
      await w.show("2026-11-03T09:00:50.000Z");
      await flush();
      assert.equal(w.wakes.length, 1);
      assert.equal(w.wakes[0].merge?.outcome, "merged");

      // 35 minutes later, unread re-send #1 fires: must NOT carry the `merge` block again.
      await w.show("2026-11-03T09:36:00.000Z");
      await flush();
      assert.equal(w.wakes.length, 2);
      assert.equal(w.wakes[1].resend, 1);
      assert.equal(w.wakes[1].merge, undefined, "folded merge block is never repeated on unread re-sends");
    });
  });

  it("recovers a dead CLI `cli-merging` claim when the PR is still OPEN without consuming the approved queue entry", async () => {
    const w = world({ ci: { checks: [check("build", "pass")], required: ["build"] } });
    await w.in(async () => {
      await w.queue();
      // CLI claims `cli-merging` with pid 2001, then dies before calling `gh pr merge`.
      const claim = claimCliMerge({ repo: REPO, pr: 7, bot: BOT, headSha: HEAD }, { ...w.deps, pid: 2001 });
      assert.equal(claim.claimed, true);
      assert.equal(readPendingMerges()[`${REPO}#7`].stage, "cli-merging");

      // pid 2001 is dead: watcher checks GitHub, sees OPEN with green checks, restores `waiting`, and merges cleanly!
      const watcher = w.makeWatcher({ pid: 1001 });
      await watcher.pass();
      assert.equal(w.wakes.length, 1);
      assert.deepEqual([w.wakes[0].status, w.wakes[0].merge.outcome, w.wakes[0].merge.headSha], ["merge-result", "merged", HEAD]);
      assert.deepEqual(readPendingMerges(), {});
    });
  });

  it("recovers a dead CLI `cli-merging` claim that landed a newer gated head and reports that actual headSha", async () => {
    const w = world({ ci: { pr: pr({ state: "MERGED", headRefOid: NEW_HEAD, mergeCommit: { oid: MERGE_COMMIT }, mergedAt: "2026-11-03T09:00:05.000Z" }) } });
    await w.in(async () => {
      // Queue was pinned to HEAD; CLI gated and landed NEW_HEAD, then died before `completeCliMerge`.
      w.gh.state.pr = pr({ headRefOid: HEAD });
      await w.queue();
      const claim = claimCliMerge({ repo: REPO, pr: 7, bot: BOT, headSha: NEW_HEAD }, { ...w.deps, pid: 2002 });
      assert.equal(claim.claimed, true);
      w.gh.state.pr = pr({ state: "MERGED", headRefOid: NEW_HEAD, mergeCommit: { oid: MERGE_COMMIT }, mergedAt: "2026-11-03T09:00:05.000Z" });

      const watcher = w.makeWatcher({ pid: 1001 });
      await watcher.pass();
      assert.equal(w.wakes.length, 1);
      assert.deepEqual([w.wakes[0].merge.outcome, w.wakes[0].merge.headSha, w.wakes[0].merge.mergeCommit], ["merged", NEW_HEAD, MERGE_COMMIT]);
    });
  });

  it("keeps `cli-merging` alive through CLI `--sync` and warns without aborting if pending-merges.json is damaged after merge", async () => {
    const r = makeRepos();
    const w = world({ ci: { checks: [check("build", "pass")], required: ["build"], pr: pr({ headRefOid: r.head, headRefName: "feature" }) } });
    try {
      await w.in(async () => {
        await w.queue({ repo: REPO });
        let mergedYet = false;
        const cliGh = fakeGh(
          () => prFields(r.head, { number: 7, url: pr().url, headRefName: "feature", ...(mergedYet ? { state: "MERGED", mergeCommit: { oid: MERGE_COMMIT }, mergedAt: "2026-11-03T09:01:00Z" } : {}) }),
          { onMerge: () => ((mergedYet = true), { code: 0 }) },
        );
        let stageDuringSync = null;
        const out = await runMerge(
          { bot: BOT, pr: 7, repoPath: r.app, syncPaths: [r.app] },
          {
            ...quick,
            run: cliGh.run,
            env: {},
            cwd: r.root,
            now: w.deps.now,
            sync: async ({ repoPath }) => {
              stageDuringSync = readPendingMerges()[`${REPO}#7`]?.stage ?? null;
              // Corrupt pending-merges.json mid-sync to verify post-merge return still succeeds with a warning.
              writeFileSync(pendingMergesPath(), "{damaged json");
              return { checkout: repoPath, action: "fast-forwarded" };
            },
          },
        );
        assert.equal(stageDuringSync, "cli-merging", "queue entry stays in cli-merging until post-merge sync finishes");
        assert.equal(out.merged, true);
        assert.equal(out.synced.length, 1);
        assert.match((out.warnings ?? []).join(" "), /merge queue state/);
      });
    } finally {
      rmSync(r.root, { recursive: true, force: true });
    }
  });

  it("cooperative stop skips the 2 s retry sleep on HTTP 429, restores `done`, and lets the successor deliver once", async () => {
    const w = world({ ci: { checks: [check("build", "pass")], required: ["build"] } });
    await w.in(async () => {
      await w.queue();
      let stopped = false;
      let release429;
      let inFlight = false;
      let sleepCalled = false;
      const watcher1 = w.makeWatcher({
        pid: 1001,
        canSend: () => !stopped,
        deliverImpl: (entry, wake, opts) =>
          deliverWake(entry, wake, {
            ...opts,
            retryDelaysMs: [2000, 5000],
            sleep: async () => {
              sleepCalled = true;
            },
            fetch: async () => {
              inFlight = true;
              await new Promise((res) => (release429 = res));
              return { ok: false, status: 429, headers: new Headers(), body: null };
            },
          }),
      });
      const passPromise = watcher1.pass();
      for (let i = 0; i < 200 && !inFlight; i++) await new Promise((res) => setTimeout(res, 2));
      assert.equal(watcher1.delivering(), true);

      // Stop arrives while attempt 1 is pending, then attempt 1 returns HTTP 429.
      stopped = true;
      release429();
      await passPromise;
      assert.equal(sleepCalled, false, "never sleeps 2 s past STOP_WAIT_MS once stop is requested");
      assert.equal(watcher1.delivering(), false);
      assert.equal(readPendingMerges()[`${REPO}#7`].stage, "done", "restored to done for the successor");
      assert.equal(readPendingMerges()[`${REPO}#7`].wakeTries ?? 0, 0, "did not burn a wake try on stop");

      // Successor delivers cleanly once.
      const watcher2 = w.makeWatcher({ pid: 1002 });
      await watcher2.pass();
      assert.equal(w.wakes.length, 1);
      assert.deepEqual(readPendingMerges(), {});
    });
  });

  it("scopes merge-wake pruning per lane so Lane 1 pruning never clears Lane 2's checkedSettles or holds", async () => {
    const w = world({ ci: { checks: [check("build", "pending")], required: ["build"] } });
    await w.in(async () => {
      upsertThread({ bot: BOT, threadId: THREAD_ID, backend: "codex", worktreePath: path.join(w.home, "wt"), branch: "feature", prUrls: [pr().url] });
      let viewCount = 0;
      const baseRun = w.deps.run;
      w.deps.run = async (cmd, args, opts) => {
        if (cmd === "gh" && args[0] === "pr" && args[1] === "view") viewCount++;
        return baseRun(cmd, args, opts);
      };
      await w.queue();
      const mergeWatch = w.makeWatcher();
      const lane1 = mergeWatch.forCoreFor("t3");
      const lane2 = mergeWatch.forCoreFor("codex");
      const item = { threadId: THREAD_ID, bot: BOT, final: true, payload: { status: "completed" } };
      const live = completed(THREAD_ID, 1, "2026-11-03T08:50:00.000Z", "2026-11-03T08:59:59.000Z", { settledAt: "2026-11-03T09:00:01.000Z" });

      // Lane 2 defers and kicks one on-demand check of the OPEN PR.
      const deferred = lane2.defers(item, { live, prUrls: [pr().url] });
      assert.ok(deferred);
      await flush();
      const viewsAfterFirstCheck = viewCount;
      assert.ok(viewsAfterFirstCheck >= 1);

      // Lane 1 prunes everything not in Lane 1 (so `gone(THREAD_ID)` is true for Lane 1!).
      lane1.prune(() => true);

      // Lane 2 re-evaluates: its `checkedSettles` must still be intact, so it does NOT defer or re-check GitHub!
      assert.equal(lane2.defers(item, { live, prUrls: [pr().url] }), null);
      await flush();
      assert.equal(viewCount, viewsAfterFirstCheck, "Lane 1 pruning did not cause Lane 2 to re-check GitHub");
    });
  });

  it("clears merge holds so core.idle() becomes true when a held merge fails (`merge-failed`)", async () => {
    let releaseMerge;
    let merging = false;
    const w = pairedWorld({
      ci: { checks: [check("build", "pass")], required: ["build"] },
      wakeConfig: { [BOT]: { settledFinal: "send" } },
      wrapRun: (baseRun) => async (cmd, args, opts) => {
        if (cmd === "gh" && args[0] === "pr" && args[1] === "merge") {
          merging = true;
          await new Promise((res) => (releaseMerge = res));
          throw new Error("merge refused by branch protection");
        }
        return baseRun(cmd, args, opts);
      },
    });
    await w.in(async () => {
      upsertThread({ bot: BOT, threadId: THREAD_ID, backend: "t3", worktreePath: path.join(w.home, "wt"), branch: "feature", prUrls: [pr().url] });
      await w.start(running(THREAD_ID, 1, "2026-11-03T08:50:00.000Z"));
      await w.show("2026-11-03T09:00:00.000Z", completed(THREAD_ID, 1, "2026-11-03T08:50:00.000Z", "2026-11-03T08:59:59.000Z"));
      await w.queue();

      const passPromise = w.mergeWatch.pass();
      for (let i = 0; i < 200 && !merging; i++) await new Promise((res) => setTimeout(res, 2));
      assert.equal(merging, true);

      // Thread settles while merge is in `merging`: final wake is held and core is not idle.
      await w.show("2026-11-03T09:00:02.000Z", completed(THREAD_ID, 1, "2026-11-03T08:50:00.000Z", "2026-11-03T08:59:59.000Z", { settledAt: "2026-11-03T09:00:01.000Z" }));
      assert.equal(w.core.idle(), false);

      // GitHub refuses the merge: both wakes go out separately AND the hold is cleared so core.idle() is true!
      releaseMerge();
      await passPromise;
      await flush();
      assert.equal(w.wakes.length, 2);
      assert.equal(w.core.idle(), true, "hold cleared once the failed merge finished");
    });
  });

  // ── Codex Review Round 2 regressions ──────────────────────────────────────────────────────────────────────────────

  it("pins an uncertain standalone OpenBot retry to standalone-only so a later final wake cannot switch delivery IDs", async () => {
    const standaloneDeliveryIds = [];
    let failStandalone = true;
    const w = pairedWorld({
      ci: { checks: [check("build", "pass")], required: ["build"] },
      botConfig: { [BOT]: { type: "openbot", url: OPENBOT_URL, secret: OPENBOT_SECRET } },
      deliverImpl: (entry, wake, opts) =>
        deliverWake(entry, wake, {
          ...opts,
          retryDelaysMs: [1],
          sleep: async () => {},
          fetch: async (_url, init) => {
            standaloneDeliveryIds.push(init.headers["x-openbot-delivery-id"]);
            if (failStandalone) {
              const err = new Error("timeout");
              err.name = "TimeoutError";
              throw err;
            }
            w.wakes.push(wake.payload);
            return { ok: true, status: 200, headers: new Headers(), body: null };
          },
        }),
    });
    await w.in(async () => {
      upsertThread({ bot: BOT, threadId: THREAD_ID, backend: "t3", worktreePath: path.join(w.home, "wt"), branch: "feature", prUrls: [pr().url] });
      await w.start(running(THREAD_ID, 1, "2026-11-03T08:50:00.000Z"));
      await w.show("2026-11-03T09:00:00.000Z", completed(THREAD_ID, 1, "2026-11-03T08:50:00.000Z", "2026-11-03T08:59:59.000Z"));
      // Deliver turn 1's completed wake first so merge-watch sends standalone merge-result.
      await w.show("2026-11-03T09:01:00.000Z");
      assert.equal(w.wakes.length, 1);

      await w.queue();
      await w.mergeWatch.pass();
      assert.equal(readPendingMerges()[`${REPO}#7`].stage, "done");
      assert.equal(readPendingMerges()[`${REPO}#7`].standaloneOnly, true);

      // Even if a new turn finishes and settles now, the final wake must NOT fold the standaloneOnly merge.
      await w.show("2026-11-03T09:02:00.000Z", completed(THREAD_ID, 2, "2026-11-03T09:01:30.000Z", "2026-11-03T09:01:55.000Z", { settledAt: "2026-11-03T09:01:59.000Z" }));
      assert.equal(w.wakes[w.wakes.length - 1].merge, undefined, "final wake did not steal standaloneOnly merge");

      // Next standalone retry succeeds with the exact same OpenBot delivery ID.
      failStandalone = false;
      await w.mergeWatch.pass();
      assert.equal(new Set(standaloneDeliveryIds).size, 1, "all standalone attempts used the exact same OpenBot delivery ID");
      assert.deepEqual(readPendingMerges(), {});
    });
  });

  it("does not starve merge-result when an unsettled thread has a pending question or was removed from tracked", async () => {
    let tracked = [{ bot: BOT, threadId: THREAD_ID }];
    const w = pairedWorld({
      ci: { checks: [check("build", "pass")], required: ["build"] },
      tracked,
    });
    await w.in(async () => {
      // Unsettled thread with a completed run AND an unanswered pending question (`question-pending`, not `completed`).
      upsertThread({ bot: BOT, threadId: THREAD_ID, backend: "t3", worktreePath: null, branch: "feature", prUrls: [pr().url] });
      await w.start(running(THREAD_ID, 1, "2026-11-03T08:50:00.000Z"));
      await w.show(
        "2026-11-03T09:00:00.000Z",
        completed(THREAD_ID, 1, "2026-11-03T08:50:00.000Z", "2026-11-03T08:59:59.000Z", {
          pendingRuntimeRequest: { id: "req_1", kind: "user_input", createdAt: "2026-11-03T08:59:59.000Z" },
        }),
      );
      await w.queue();
      assert.equal(w.core.willWakeThread(THREAD_ID, BOT), false, "question-pending thread cannot fold a merge");
      await w.mergeWatch.pass();
      assert.ok(w.wakes.some((p) => p.status === "merge-result" && p.merge?.outcome === "merged"), "standalone merge-result sent immediately");
    });

    // Also verify untracked thread with a cached snapshot returns false from willWakeThread.
    const w2 = pairedWorld({ ci: { checks: [check("build", "pass")], required: ["build"] }, tracked: [] });
    await w2.in(async () => {
      await w2.start(completed(THREAD_ID, 1, "2026-11-03T08:50:00.000Z", "2026-11-03T08:59:59.000Z"));
      assert.equal(w2.core.willWakeThread(THREAD_ID, BOT), false, "untracked thread with cached snapshot returns false");
    });
  });

  it("interrupts an in-progress 5 s webhook retry sleep when cooperative stop arrives so the watcher exits cleanly", async () => {
    const w = world({ ci: { checks: [check("build", "pass")], required: ["build"] } });
    await w.in(async () => {
      await w.queue();
      let stopped = false;
      let attempts = 0;
      const watcher = w.makeWatcher({
        pid: 1001,
        canSend: () => !stopped,
        deliverImpl: (entry, wake, opts) =>
          deliverWake(entry, wake, {
            ...opts,
            retryDelaysMs: [5000],
            fetch: async () => {
              attempts++;
              // Schedule stop 80 ms after the 429 puts deliverWake into its 5 s retry sleep.
              setTimeout(() => (stopped = true), 80);
              return { ok: false, status: 429, headers: new Headers(), body: null };
            },
          }),
      });
      const started = Date.now();
      await watcher.pass();
      const elapsed = Date.now() - started;
      assert.equal(attempts, 1);
      assert.ok(elapsed < STOP_WAIT_MS, `interrupted 5 s retry sleep in ${elapsed} ms (< ${STOP_WAIT_MS} ms)`);
      assert.equal(readPendingMerges()[`${REPO}#7`].stage, "done", "restored to done for the successor");
    });
  });

  it("reserves CLI ownership on an unqueued PR so a concurrent merge-when-green refuses with merge-already-pending", async () => {
    const r = makeRepos();
    const w = world({ ci: { checks: [check("build", "pass")], required: ["build"], pr: pr({ headRefOid: r.head, headRefName: "feature" }) } });
    try {
      await w.in(async () => {
        let mergedYet = false;
        let releaseSync;
        let syncing = false;
        const cliGh = fakeGh(
          () => prFields(r.head, { number: 7, url: pr().url, headRefName: "feature", ...(mergedYet ? { state: "MERGED", mergeCommit: { oid: MERGE_COMMIT }, mergedAt: "2026-11-03T09:01:00Z" } : {}) }),
          { onMerge: () => ((mergedYet = true), { code: 0 }) },
        );
        const mergePromise = runMerge(
          { bot: BOT, pr: 7, repoPath: r.app, syncPaths: [r.app] },
          {
            ...quick,
            run: cliGh.run,
            env: {},
            cwd: r.root,
            now: w.deps.now,
            sync: async ({ repoPath }) => {
              syncing = true;
              await new Promise((res) => (releaseSync = res));
              return { checkout: repoPath, action: "fast-forwarded" };
            },
          },
        );
        for (let i = 0; i < 200 && !syncing; i++) await new Promise((res) => setTimeout(res, 2));
        assert.equal(syncing, true);

        // Queuing merge-when-green for the same bot while CLI merge is in progress must refuse.
        const err = await refusal(() => w.queue({ repo: REPO }));
        assert.equal(err.code, "merge-already-pending");
        assert.equal(err.hint, "Wait for its `merge-result` wake instead of queuing again.");

        releaseSync();
        const out = await mergePromise;
        assert.equal(out.merged, true);
        assert.equal(w.wakes.length, 0);
      });
    } finally {
      rmSync(r.root, { recursive: true, force: true });
    }
  });

  it("keeps a live CLI claim valid through a 10-minute slow sync so the watcher does not take over", async () => {
    const w = world({ ci: { checks: [check("build", "pass")], required: ["build"] } });
    await w.in(async () => {
      await w.queue();
      // Live CLI pid 1002 claims `cli-merging`.
      const claim = claimCliMerge({ repo: REPO, pr: 7, bot: BOT, headSha: HEAD }, { ...w.deps, pid: 1002 });
      assert.equal(claim.claimed, true);
      w.gh.state.pr = pr({ state: "MERGED", headRefOid: HEAD, mergeCommit: { oid: MERGE_COMMIT }, mergedAt: "2026-11-03T09:00:05.000Z" });

      // Advance clock 10 minutes while pid 1002 is still alive: watcher must NOT take over or send a duplicate wake.
      w.tick(10 * MIN);
      await w.makeWatcher({ pid: 1001 }).pass();
      assert.equal(w.wakes.length, 0);
      assert.equal(readPendingMerges()[`${REPO}#7`].stage, "cli-merging");
    });
  });

  it("honors queue timeout during abandoned CLI recovery when gh pr view keeps failing", async () => {
    const w = world({ ci: { checks: [check("build", "pass")], required: ["build"] } });
    await w.in(async () => {
      await w.queue({ timeout: "5" });
      const claim = claimCliMerge({ repo: REPO, pr: 7, bot: BOT, headSha: HEAD }, { ...w.deps, pid: 2099 });
      assert.equal(claim.claimed, true);
      // pid 2099 is dead, and GitHub is unreachable.
      w.deps.run = async () => {
        throw new Error("github unreachable");
      };
      const watcher = w.makeWatcher({ pid: 1001 });
      await watcher.pass();
      assert.equal(w.wakes.length, 0, "still within 5 min timeout");
      assert.equal(readPendingMerges()[`${REPO}#7`].stage, "cli-merging");

      // Past timeoutAt: sends unknown wake and clears the entry.
      w.tick(6 * MIN);
      await watcher.pass();
      assert.equal(w.wakes.length, 1);
      assert.equal(w.wakes[0].merge.outcome, "unknown");
      assert.deepEqual(readPendingMerges(), {});
    });
  });

  it("persists a stable doneAt for pre-upgrade done entries so OpenBot retries keep one delivery ID", async () => {
    const w = world({ ci: { checks: [check("build", "pass")], required: ["build"] } });
    await w.in(async () => {
      // Simulate a pre-upgrade `done` entry with no `doneAt`.
      mkdirSync(path.dirname(pendingMergesPath()), { recursive: true });
      writeFileSync(
        pendingMergesPath(),
        JSON.stringify({
          version: 1,
          nextRev: 2,
          merges: {
            [`${REPO}#7`]: {
              bot: BOT,
              repo: REPO,
              pr: 7,
              url: pr().url,
              branch: "feature",
              base: "main",
              headSha: HEAD,
              method: "merge",
              threads: [],
              stage: "done",
              rev: 1,
              outcome: { outcome: "merged", mergeCommit: MERGE_COMMIT, settled: [] },
            },
          },
        }),
      );
      const deliveryIds = [];
      let failFirst = true;
      const watcher = w.makeWatcher({
        readConfig: () => ({ bots: { [BOT]: { type: "openbot", url: OPENBOT_URL, secret: OPENBOT_SECRET } } }),
        deliverImpl: (entry, wake, opts) =>
          deliverWake(entry, wake, {
              ...opts,
              retryDelaysMs: [],
              fetch: async (_url, init) => {
                deliveryIds.push(init.headers["x-openbot-delivery-id"]);
                if (failFirst) {
                  failFirst = false;
                  const err = new Error("timeout");
                  err.name = "TimeoutError";
                  throw err;
                }
                return { ok: true, status: 200, headers: new Headers(), body: null };
              },
            },
          ),
      });
      await watcher.pass();
      assert.ok(readPendingMerges()[`${REPO}#7`].doneAt, "doneAt persisted on first claim");
      w.tick(MIN);
      await watcher.pass();
      assert.equal(deliveryIds.length, 2);
      assert.equal(deliveryIds[0], deliveryIds[1], "retry kept the exact same OpenBot delivery ID");
    });
  });

  it("still triggers --restart-watcher when a folded delivery ends with an uncertain response", async () => {
    const w = pairedWorld({
      ci: { checks: [check("build", "pass")], required: ["build"] },
      postImpl: (entry, payload, opts) =>
        deliverWake(entry, toWake(payload), {
          ...opts,
          sleep: async () => {},
          fetch: async () => {
            throw new TypeError("fetch failed");
          },
        }),
    });
    await w.in(async () => {
      upsertThread({ bot: BOT, threadId: THREAD_ID, backend: "t3", worktreePath: path.join(w.home, "wt"), branch: "feature", prUrls: [pr().url] });
      await w.start(running(THREAD_ID, 1, "2026-11-03T08:50:00.000Z"));
      await w.show("2026-11-03T09:00:00.000Z", completed(THREAD_ID, 1, "2026-11-03T08:50:00.000Z", "2026-11-03T08:59:59.000Z"));
      await w.queue({}, { "restart-watcher": true });
      await w.mergeWatch.pass();

      await w.show("2026-11-03T09:00:02.000Z", completed(THREAD_ID, 1, "2026-11-03T08:50:00.000Z", "2026-11-03T08:59:59.000Z", { settledAt: "2026-11-03T09:00:01.000Z" }));
      await flush();
      assert.equal(w.restarts.length, 1, "--restart-watcher ran even when folded response was uncertain");
      assert.equal(readDeliveredMerges()[`${REPO}#7`][BOT.toLowerCase()].via, "folded-uncertain");
    });
  });

  // ── Codex Review Round 3 regressions ──────────────────────────────────────────────────────────────────────────────

  it("recovers an interrupted standalone OpenBot delivery on the same delivery ID after the watcher is killed mid-POST", async () => {
    const w = world({ ci: { checks: [check("build", "pass")], required: ["build"] } });
    await w.in(async () => {
      await w.queue();
      const deliveryIds = [];
      let releaseHanging;
      let posted = false;
      const openbotConfig = () => ({ bots: { [BOT]: { type: "openbot", url: OPENBOT_URL, secret: OPENBOT_SECRET } } });
      const watcher1 = w.makeWatcher({
        pid: 1001,
        readConfig: openbotConfig,
        deliverImpl: (entry, wake, opts) =>
          deliverWake(entry, wake, {
            ...opts,
            retryDelaysMs: [],
            fetch: async (_url, init) => {
              deliveryIds.push(init.headers["x-openbot-delivery-id"]);
              posted = true;
              await new Promise((res) => (releaseHanging = res));
              return { ok: false, status: 503, headers: new Headers(), body: null };
            },
          }),
      });
      const pass1 = watcher1.pass();
      for (let i = 0; i < 200 && !posted; i++) await new Promise((res) => setTimeout(res, 2));
      assert.equal(readPendingMerges()[`${REPO}#7`].stage, "delivering");

      // Watcher 1 is killed mid-POST: successor recovers to `done` (standaloneOnly) and retries the same OpenBot delivery ID.
      w.alivePids.delete(1001);
      const watcher2 = w.makeWatcher({
        pid: 1002,
        readConfig: openbotConfig,
        deliverImpl: (entry, wake, opts) =>
          deliverWake(entry, wake, {
            ...opts,
            retryDelaysMs: [],
            fetch: async (_url, init) => {
              deliveryIds.push(init.headers["x-openbot-delivery-id"]);
              w.wakes.push(wake.payload);
              return { ok: true, status: 200, headers: new Headers(), body: null };
            },
          }),
      });
      await watcher2.pass();
      assert.equal(w.wakes.length, 1, "successor delivered the interrupted standalone OpenBot wake");
      assert.equal(deliveryIds.length, 2);
      assert.equal(deliveryIds[0], deliveryIds[1], "successor retried the exact same OpenBot delivery ID");
      assert.deepEqual(readPendingMerges(), {});
      releaseHanging();
      await pass1;
    });
  });

  it("does not retry a folded completed wake without `merge` on later polls after an uncertain folded response", async () => {
    let postCount = 0;
    const w = pairedWorld({
      ci: { checks: [check("build", "pass")], required: ["build"] },
      botConfig: { [BOT]: { type: "openbot", url: OPENBOT_URL, secret: OPENBOT_SECRET } },
      postImpl: (entry, payload, opts) =>
        deliverWake(entry, toWake(payload), {
          ...opts,
          retryDelaysMs: [],
          fetch: async () => {
            postCount++;
            const err = new Error("timeout");
            err.name = "TimeoutError";
            throw err;
          },
        }),
    });
    await w.in(async () => {
      upsertThread({ bot: BOT, threadId: THREAD_ID, backend: "t3", worktreePath: path.join(w.home, "wt"), branch: "feature", prUrls: [pr().url] });
      await w.start(running(THREAD_ID, 1, "2026-11-03T08:50:00.000Z"));
      await w.show("2026-11-03T09:00:00.000Z", completed(THREAD_ID, 1, "2026-11-03T08:50:00.000Z", "2026-11-03T08:59:59.000Z"));
      await w.queue();
      await w.mergeWatch.pass();

      await w.show("2026-11-03T09:00:02.000Z", completed(THREAD_ID, 1, "2026-11-03T08:50:00.000Z", "2026-11-03T08:59:59.000Z", { settledAt: "2026-11-03T09:00:01.000Z" }));
      await flush();
      assert.equal(postCount, 1);

      // Subsequent polls must NOT retry the final completed wake without its `merge` block.
      await w.show("2026-11-03T09:00:10.000Z");
      await w.show("2026-11-03T09:01:00.000Z");
      await flush();
      assert.equal(postCount, 1, "no second POST without merge after uncertain folded delivery");
    });
  });

  it("preserves each bot's live CLI reservation so a second bot cannot overwrite the first bot's claim", async () => {
    const w = world({ ci: { checks: [check("build", "pass")], required: ["build"] } });
    await w.in(async () => {
      const claim1 = claimCliMerge({ repo: REPO, pr: 7, bot: BOT, headSha: HEAD }, { ...w.deps, pid: 1001 });
      assert.equal(claim1.claimed, true);
      // A second bot claims the same unqueued PR: must NOT overwrite BOT's reservation.
      const claim2 = claimCliMerge({ repo: REPO, pr: 7, bot: OTHER_BOT, headSha: HEAD }, { ...w.deps, pid: 1002 });
      assert.equal(claim2.claimed, true);

      // BOT trying to queue merge-when-green while its own CLI merge is live is still refused.
      const err = await refusal(() => w.queue({ bot: BOT }));
      assert.equal(err.code, "merge-already-pending");
    });
  });

  it("preserves uncertainty and --restart-watcher when an OpenBot folded retry fails permanently (timeout then HTTP 401)", async () => {
    let attempt = 0;
    const w = pairedWorld({
      ci: { checks: [check("build", "pass")], required: ["build"] },
      botConfig: { [BOT]: { type: "openbot", url: OPENBOT_URL, secret: OPENBOT_SECRET } },
      postImpl: (entry, payload, opts) =>
        deliverWake(entry, toWake(payload), {
          ...opts,
          retryDelaysMs: [1],
          sleep: async () => {},
          fetch: async () => {
            attempt++;
            if (attempt === 1) {
              const err = new Error("timeout");
              err.name = "TimeoutError";
              throw err;
            }
            return { ok: false, status: 401, headers: new Headers(), body: null };
          },
        }),
    });
    await w.in(async () => {
      upsertThread({ bot: BOT, threadId: THREAD_ID, backend: "t3", worktreePath: path.join(w.home, "wt"), branch: "feature", prUrls: [pr().url] });
      await w.start(running(THREAD_ID, 1, "2026-11-03T08:50:00.000Z"));
      await w.show("2026-11-03T09:00:00.000Z", completed(THREAD_ID, 1, "2026-11-03T08:50:00.000Z", "2026-11-03T08:59:59.000Z"));
      await w.queue({}, { "restart-watcher": true });
      await w.mergeWatch.pass();

      await w.show("2026-11-03T09:00:02.000Z", completed(THREAD_ID, 1, "2026-11-03T08:50:00.000Z", "2026-11-03T08:59:59.000Z", { settledAt: "2026-11-03T09:00:01.000Z" }));
      await flush();
      assert.equal(attempt, 2);
      assert.equal(readDeliveredMerges()[`${REPO}#7`][BOT.toLowerCase()].via, "folded-uncertain");
      assert.equal(w.restarts.length, 1, "--restart-watcher honored when timeout is followed by HTTP 401");
    });
  });

  it("honors --restart-watcher even when the bot's webhook configuration was removed after queuing", async () => {
    const w = world({ ci: { checks: [check("build", "pass")], required: ["build"] } });
    await w.in(async () => {
      await w.queue({}, { "restart-watcher": true });
      const watcher = w.makeWatcher({ readConfig: () => ({ bots: {} }) });
      await watcher.pass();
      assert.equal(w.restarts.length, 1, "--restart-watcher still runs after missing-webhook permanent drop");
      assert.deepEqual(readPendingMerges(), {});
    });
  });

  it("renews CLI ownership during sequential slow `--sync` steps so a live CLI is never stolen past the lease window", async () => {
    const r = makeRepos();
    const w = world({ ci: { checks: [check("build", "pass")], required: ["build"], pr: pr({ headRefOid: r.head, headRefName: "feature" }) } });
    try {
      await w.in(async () => {
        await w.queue({ repo: REPO });
        let mergedYet = false;
        const cliGh = fakeGh(
          () => prFields(r.head, { number: 7, url: pr().url, headRefName: "feature", ...(mergedYet ? { state: "MERGED", mergeCommit: { oid: MERGE_COMMIT }, mergedAt: "2026-11-03T09:01:00Z" } : {}) }),
          { onMerge: () => ((mergedYet = true), { code: 0 }) },
        );
        let step = 0;
        const out = await runMerge(
          { bot: BOT, pr: 7, repoPath: r.app, syncPaths: [r.app, r.app] },
          {
            ...quick,
            run: cliGh.run,
            env: {},
            cwd: r.root,
            now: w.deps.now,
            sync: async ({ repoPath }) => {
              step++;
              // Advance clock 40 minutes per sync (total 80 min > 60 min lease) while verifying watcher never steals it.
              w.tick(40 * MIN);
              if (step === 2) {
                await w.makeWatcher({ pid: 1001 }).pass();
                assert.equal(w.wakes.length, 0, "renewed CLI lease kept watcher from stealing during sequential syncs");
              }
              return { checkout: repoPath, action: "fast-forwarded" };
            },
          },
        );
        assert.equal(out.merged, true);
        assert.equal(out.synced.length, 2);
      });
    } finally {
      rmSync(r.root, { recursive: true, force: true });
    }
  });
});
