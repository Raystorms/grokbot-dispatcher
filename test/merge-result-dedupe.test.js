// Regression tests for every duplicate merge-result wake path and for folding a succeeded merge into a thread's
// final / completed wake (never when the merge failed). Fake gh and fake clocks only.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { OTHER_THREAD_ID, THREAD_ID } from "./fixtures.js";
import { withHome } from "./cli-env.js";
import { guardChildProcesses } from "./helpers/child-guard.js";
import { fakeGh, makeRepos, prFields, quick } from "./repo-helpers.js";
import { check, fakeCi, HEAD, MERGE_COMMIT, pr, REPO } from "./gh-ci-helpers.js";
import { run as mergeWhenGreen } from "../lib/cli/commands/merge-when-green.js";
import { runMerge } from "../lib/repo/merge.js";
import { readDeliveredMerges, readPendingMerges } from "../lib/repo/merge-queue.js";
import { createMergeWatch } from "../lib/watcher/merge-watch.js";
import { createWatcherCore } from "../lib/watcher/core/index.js";
import { pendingWork } from "../lib/backend/t3/pending-work.js";
import { deliveryIdFor } from "../lib/notifiers/openbot.js";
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
  const makeWatcher = ({ pid = 1001, deliverImpl, lanes = () => [], canSend = () => true, foldWaitMs, mergeHoldMs } = {}) =>
    createMergeWatch(
      {
        log: (event, fields) => logs.push({ event, ...fields }),
        canSend,
        readConfig: () => ({ bots: { [BOT]: { url: "https://example.com/hook" }, [OTHER_BOT]: { url: "https://example.com/hook2" } } }),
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
function pairedWorld({ ci = {}, tracked = [{ bot: BOT, threadId: THREAD_ID }], postImpl, fetchResultImpl, wrapRun } = {}) {
  const w = world({ ci });
  if (wrapRun) w.deps.run = wrapRun(w.gh.run);
  const state = { createdAt: "2026-11-03T08:00:00.000Z", threads: {} };
  const settledSection = { threads: {} };
  let core = null;
  const mergeWatch = w.makeWatcher({
    lanes: () => (core ? [{ core }] : []),
  });
  core = createWatcherCore({
    pendingWork,
    state,
    baseline: false,
    settled: settledSection,
    persistSettled: () => true,
    persist: () => {},
    readTracked: () => tracked.map((t) => (settledSection.threads[t.threadId] ? { ...t, settled: true, settledAt: settledSection.threads[t.threadId].settledAt } : t)),
    readConfig: () => ({ bots: { [BOT]: { url: "https://example.com/hook", key: "k", header: "Authorization" } } }),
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

  it("never folds a failed merge (`not-merged`) into a thread's final wake: both wakes go out separately", async () => {
    const w = pairedWorld({ ci: { checks: [check("build", "fail", { job: 201 })], required: ["build"] } });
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
    assert.deepEqual(hints, { readNeeded: false, next: "merged: tell the user, launch the next task" });
  });
});
