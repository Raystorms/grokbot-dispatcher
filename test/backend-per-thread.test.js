// The backend each thread belongs to: stored in its record (old records are t3's), carried into the
// tracked threads, used to route thread ids to their backend, and to give the watcher one lane per backend.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CAPABILITIES, openThreadWorker, openWorker, registerBackend } from "../lib/backend/index.js";
import { DEFAULT_BACKEND, recordBackend } from "../lib/backend/default.js";
import { readNotifyState, writeNotifyState } from "../lib/state/notify-state-store.js";
import { notifyStatePath } from "../lib/paths.js";
import { writeJsonAtomic } from "../lib/json-store.js";
import { createLane, createLaneSet, ownThreads } from "../lib/watcher/lane.js";
import { previousSeenAt, readLastWatcher, recordLastWatcher, seenByBackend } from "../lib/watcher/supervisor.js";
import { run as runLaunch } from "../lib/cli/commands/launch.js";
import { run as runFork } from "../lib/cli/commands/fork.js";
import { run as runSettle } from "../lib/cli/commands/settle.js";
import { run as runRename } from "../lib/cli/commands/rename.js";
import { run as runThreads } from "../lib/cli/commands/threads.js";
import { withHome } from "./cli-env.js";
import { BOT_ID, OTHER_THREAD_UUID, THREAD_ID, THREAD_UUID } from "./fixtures.js";
import { setBotName } from "../lib/state/bots.js";
import { botThreads, trackedThreads, upsertThread } from "../lib/state/thread-store.js";

const T0 = "2026-10-21T07:00:00.000Z";
const AFTER = "2026-10-21T08:00:00.000Z";
const TOKEN = `${"a".repeat(20)}.${"b".repeat(20)}`;

/** A home with the bot files given (`{ bot: [records] }`) and, when `t3Port` is set, a T3 key and runtime file. */
function makeHome(logs = {}, { t3Port } = {}) {
  const home = mkdtempSync(path.join(tmpdir(), "gd-per-thread-"));
  const data = path.join(home, ".grokbot-dispatcher");
  mkdirSync(data, { recursive: true });
  for (const [bot, threads] of Object.entries(logs)) for (const rec of threads) upsertThread({ ...rec, bot }, { dir: data });
  if (t3Port) {
    mkdirSync(path.join(home, ".t3", "userdata"), { recursive: true });
    writeFileSync(path.join(home, ".t3", "userdata", "server-runtime.json"), JSON.stringify({ port: t3Port }));
    writeFileSync(path.join(data, "t3-shared.token"), `${TOKEN}\n`);
  }
  return home;
}

/**
 * A second backend for the tests: its full ids start with `fake_`, a short id is any prefix of one of
 * `ids` (its own threads), and every call is recorded.
 */
function fakeBackend(name, { ids = [], groups = {} } = {}) {
  const calls = [];
  const record = (group, m) => async (session, ...args) => {
    calls.push({ group, m, bot: session.bot, args });
    return groups[group]?.[m]?.(...args) ?? {};
  };
  const backend = { name, connect: async () => ({}) };
  for (const group of ["threads", "turns", "models", "organize", ...Object.keys(groups)]) {
    backend[group] = Object.fromEntries(CAPABILITIES[group].map((m) => [m, record(group, m)]));
  }
  backend.threads.owns = (_session, id) => String(id).startsWith("fake_");
  backend.threads.resolveId = async (session, raw) => {
    calls.push({ group: "threads", m: "resolveId", bot: session.bot, args: [raw] });
    if (backend.threads.owns(session, raw)) return raw;
    const found = ids.filter((id) => id.slice("fake_".length).startsWith(raw));
    if (found.length === 1) return found[0];
    const err = new Error(found.length ? `"${raw}" is ambiguous` : `No thread matches "${raw}".`);
    err.code = found.length ? "thread-id-ambiguous" : "no-thread-match";
    throw err;
  };
  return { backend, calls };
}

/** A T3 server that only answers the shell snapshot, recording each request. */
async function fakeT3(shell) {
  const seen = [];
  const server = createServer((req, res) => {
    seen.push(req.url);
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/orchestration/shell") return res.end(JSON.stringify(shell));
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, seen, port: server.address().port };
}

describe("old records are read as t3's", () => {
  it("a record names its backend; one that names none (or a blank one) is the default backend's", () => {
    assert.equal(DEFAULT_BACKEND, "t3");
    assert.equal(recordBackend({ threadId: "th_1" }), "t3");
    assert.equal(recordBackend({ threadId: "th_1", backend: "  " }), "t3");
    assert.equal(recordBackend({ threadId: "th_1", backend: " Fake " }), "fake");
  });

  it("botThreads and trackedThreads carry each record's backend, one given none as t3", async () => {
    const home = makeHome({
      CoreBot: [{ threadId: THREAD_ID, projectId: "p", title: "old", createdAt: T0 }, { threadId: "fake_1", backend: "fake", title: "new", createdAt: AFTER }],
      KitBot: [{ threadId: "th_2", backend: "t3", pauseAt: 10 }],
    });
    await withHome(home, () => {
      assert.deepEqual(
        botThreads("CoreBot").map((r) => [r.threadId, r.backend, r.title, r.state]),
        [[THREAD_ID, "t3", "old", "active"], ["fake_1", "fake", "new", "active"]],
      );
      assert.deepEqual(trackedThreads(), [
        { bot: "CoreBot", threadId: THREAD_ID, backend: "t3", settled: false },
        { bot: "CoreBot", threadId: "fake_1", backend: "fake", settled: false },
        { bot: "KitBot", threadId: "th_2", backend: "t3", settled: false, pauseAt: 10 },
      ]);
    });
  });

  it("the t3 watcher state stays in notify-state.json; another backend's has its own file", async () => {
    const home = makeHome();
    await withHome(home, () => {
      assert.equal(path.basename(notifyStatePath()), "notify-state.json");
      assert.equal(path.basename(notifyStatePath("t3")), "notify-state.json");
      assert.equal(path.basename(notifyStatePath("fake")), "notify-state.fake.json");
      // A state file written before backends existed is the t3 lane's.
      writeJsonAtomic(notifyStatePath(), { version: 1, createdAt: T0, threads: { [THREAD_ID]: { key: "completed:r1" } } });
      writeNotifyState({ version: 1, createdAt: T0, threads: { fake_1: { key: "completed:r9" } } }, { backend: "fake" });
      assert.deepEqual(Object.keys(readNotifyState().state.threads), [THREAD_ID]);
      assert.deepEqual(Object.keys(readNotifyState({ backend: "t3" }).state.threads), [THREAD_ID]);
      assert.deepEqual(Object.keys(readNotifyState({ backend: "fake" }).state.threads), ["fake_1"]);
    });
  });
});

describe("thread ids route to the backend that owns them", () => {
  const FAKE_FULL = `fake_${OTHER_THREAD_UUID}`;
  const fake = fakeBackend("fake", { ids: [FAKE_FULL] });
  let unregister;
  before(() => {
    unregister = registerBackend(fake.backend);
  });
  after(() => unregister());

  const logs = {
    CoreBot: [
      { threadId: THREAD_ID, projectId: "p", title: "t3 thread", createdAt: T0 },
      { threadId: FAKE_FULL, backend: "fake", title: "fake thread", createdAt: T0 },
    ],
  };

  it("a logged thread goes to the backend its record names (t3 for an old record)", async () => {
    await withHome(makeHome(logs), async () => {
      const t3 = await openThreadWorker(THREAD_ID, { bot: "CoreBot" });
      assert.deepEqual([t3.worker.backend, t3.threadId], ["t3", THREAD_ID]);
      const other = await openThreadWorker(FAKE_FULL, { bot: "CoreBot" });
      assert.deepEqual([other.worker.backend, other.threadId], ["fake", FAKE_FULL]);
    });
  });

  it("a full id no bot logged goes to the backend that takes it for its own, without a lookup", async () => {
    await withHome(makeHome(), async () => {
      const t3Id = "thread:project:p:unlogged";
      const t3 = await openThreadWorker(t3Id, { bot: "CoreBot" });
      assert.deepEqual([t3.worker.backend, t3.threadId], ["t3", t3Id]);
      const other = await openThreadWorker("fake_unlogged", { bot: "CoreBot" });
      assert.deepEqual([other.worker.backend, other.threadId], ["fake", "fake_unlogged"]);
      // No --bot (`thread <id>`): the same.
      assert.equal((await openThreadWorker("fake_unlogged")).worker.backend, "fake");
    });
  });

  it("a short id is looked up by the backends the bot uses; each finds only its own threads", async () => {
    // T3 lists neither thread: the fake one's short id must not be taken from the log as a T3 id.
    const t3 = await fakeT3({ threads: [], archivedThreads: [] });
    try {
      await withHome(makeHome(logs, { t3Port: t3.port }), async () => {
        const mine = await openThreadWorker(THREAD_UUID.slice(0, 8), { bot: "CoreBot" });
        assert.deepEqual([mine.worker.backend, mine.threadId], ["t3", THREAD_ID]);
        assert.deepEqual(t3.seen, [], "found in the bot's log: T3 not asked");
        const other = await openThreadWorker(OTHER_THREAD_UUID.slice(0, 8), { bot: "CoreBot" });
        assert.deepEqual([other.worker.backend, other.threadId], ["fake", FAKE_FULL]);
        assert.deepEqual(t3.seen, ["/api/orchestration/shell"], "t3 looked among its own threads, not the fake one's record");
      });
    } finally {
      t3.server.close();
    }
  });

  it("a short id that matches a thread on each backend is refused as ambiguous", async () => {
    // Both ids start with f00d.
    await withHome(makeHome(logs), async () => {
      await assert.rejects(openThreadWorker("f00d", { bot: "CoreBot" }), (e) => {
        assert.equal(e.code, "thread-id-ambiguous");
        assert.match(e.message, /matches 2 threads/);
        assert.ok(e.message.includes(THREAD_ID) && e.message.includes(FAKE_FULL), e.message);
        return true;
      });
    });
  });

  it("a short id is refused when a backend that could hold it fails to answer, even if another finds one", async () => {
    const down = fakeBackend("down");
    down.backend.threads.resolveId = async () => {
      throw new Error("down backend unreachable");
    };
    const removeDown = registerBackend(down.backend);
    try {
      await withHome(makeHome({ CoreBot: [{ threadId: FAKE_FULL, backend: "fake" }] }), async () => {
        // The selected backend can't be asked: the fake backend's match may not be the only one.
        await assert.rejects(openThreadWorker(OTHER_THREAD_UUID.slice(0, 8), { bot: "CoreBot", name: "down" }), /down backend unreachable/);
        // The same id is found when every backend answers.
        const ok = await openThreadWorker(OTHER_THREAD_UUID.slice(0, 8), { bot: "CoreBot", name: "fake" });
        assert.deepEqual([ok.worker.backend, ok.threadId], ["fake", FAKE_FULL]);
      });
    } finally {
      removeDown();
    }
  });

  it("a short id that may name a logged thread on a backend this build doesn't have is refused", async () => {
    await withHome(makeHome({ CoreBot: [{ threadId: FAKE_FULL, backend: "fake" }, { threadId: `gone:${OTHER_THREAD_UUID}`, backend: "gone" }] }), async () => {
      // The fake backend alone would match it, but the gone backend's thread can't be ruled out.
      await assert.rejects(openThreadWorker(OTHER_THREAD_UUID.slice(0, 8), { bot: "CoreBot", name: "fake" }), (e) => e.code === "unknown-backend" && /give the full id/.test(e.message));
      // The full id still reaches the fake backend.
      assert.equal((await openThreadWorker(FAKE_FULL, { bot: "CoreBot", name: "fake" })).worker.backend, "fake");
    });
  });

  it("a record naming a backend this build doesn't have fails with unknown-backend", async () => {
    await withHome(makeHome({ CoreBot: [{ threadId: "gone_1", backend: "gone" }] }), async () => {
      await assert.rejects(openThreadWorker("gone_1", { bot: "CoreBot" }), (e) => e.code === "unknown-backend" && /"gone" backend/.test(e.message));
    });
  });
});

describe("commands use the thread's backend and record it", () => {
  const settled = [];
  const fake = fakeBackend("fake", {
    groups: {
      models: { validate: ({ model }) => ({ modelSelection: { instanceId: "inst", model }, warnings: [] }) },
      turns: { launch: () => ({ threadId: "fake_new", projectId: "p", messageId: "m1", branch: null, attachments: [], resumed: false, workspaceStrategy: "local" }) },
      threads: { get: () => ({ id: "fake_new", title: "src", projectId: "p", instanceId: "inst", model: "m" }) },
      organize: {
        fork: () => ({ forkThreadId: "fake_fork", title: "fork" }),
        rename: (_threadId, title) => ({ title }),
        settle: () => (settled.push("settle"), { settled: true }),
      },
    },
  });
  let unregister;
  before(() => {
    unregister = registerBackend(fake.backend);
  });
  after(() => unregister());

  it("launch on the selected backend and fork of its thread record that backend; settle reaches it, not t3", async () => {
    await withHome(makeHome(), async () => {
      process.env.GROKBOT_DISPATCHER_BACKEND = "fake";
      setBotName(BOT_ID, "CoreBot");
      const launched = await runLaunch({ values: { bot: BOT_ID, project: "p", instance: "inst", model: "m", title: "work", prompt: "go", "pause-at": "7" }, flags: { local: true }, lists: {} });
      assert.equal(launched.threadId, "fake_new");
      // The fork and settle are routed by the record, whatever backend is selected now.
      delete process.env.GROKBOT_DISPATCHER_BACKEND;
      const forked = await runFork({ values: { bot: BOT_ID, thread: "fake_new" }, flags: {}, positional: [] }, "fork");
      assert.equal(forked.threadId, "fake_fork");
      assert.deepEqual(botThreads(BOT_ID).map((r) => [r.threadId, r.backend]), [["fake_new", "fake"], ["fake_fork", "fake"]]);
      // The fork keeps the source's own pause thresholds; with --no-pause it has none.
      const forkPause = () => botThreads(BOT_ID).find((r) => r.threadId === "fake_fork");
      assert.deepEqual([forkPause().pauseAt, Object.hasOwn(forkPause(), "pauseAtWeekly")], [7, false]);
      const noPause = await runFork({ values: { bot: BOT_ID, thread: "fake_new" }, flags: { "no-pause": true }, positional: [] }, "fork");
      assert.equal(noPause.noPause, true);
      assert.deepEqual([forkPause().pauseAt, forkPause().pauseAtWeekly], [null, null]);
      const out = await runSettle({ values: { bot: BOT_ID, thread: "fake_fork" }, flags: {}, positional: [] }, "settle");
      assert.equal(out.ok, true);
      assert.deepEqual(settled, ["settle"]);
      assert.deepEqual(fake.calls.filter((c) => c.m === "settle").map((c) => c.args), [["fake_fork"]]);
      // Titles carry the bot's display name, never its ID; renamed, its next titles carry the new one.
      assert.equal(fake.calls.find((c) => c.m === "launch").args[0].title, "CoreBot · work");
      assert.equal(fake.calls.find((c) => c.m === "fork").args[0].botName, "CoreBot");
      setBotName(BOT_ID, "GuideBot");
      const renamed = await runRename({ values: { bot: BOT_ID, thread: "fake_new", title: "next" }, flags: {}, positional: [] }, "rename");
      assert.equal(renamed.title, "GuideBot · next");
    });
  });
});

describe("threads --bot reads each thread's live state from its backend", () => {
  it("a selected backend that can't be read leaves only its own threads unknown when the bot uses another too", async () => {
    const down = fakeBackend("down");
    down.backend.threads.list = async () => {
      throw new Error("down backend unreachable");
    };
    const live = fakeBackend("fake", { groups: { threads: { list: () => [{ id: "fake_1", title: "live title", status: "idle", settled: false, archived: false }] } } });
    // Lists none of its threads: its record shows unknown, whatever another backend lists.
    const other = fakeBackend("other", { groups: { threads: { list: () => [] } } });
    const removers = [registerBackend(down.backend), registerBackend(live.backend), registerBackend(other.backend)];
    try {
      await withHome(makeHome({ CoreBot: [{ threadId: "down_1", backend: "down" }, { threadId: "fake_1", backend: "fake" }] }), async () => {
        process.env.GROKBOT_DISPATCHER_BACKEND = "down";
        const out = await runThreads({ values: { bot: "CoreBot" } });
        assert.deepEqual(out.threads.map((t) => [t.threadId, t.backend, t.status]), [["down_1", "down", "unknown"], ["fake_1", "fake", "idle"]]);
        assert.equal(out.warnings.length, 1);
        assert.match(out.warnings[0], /"down" backend's threads could not be read/);
      });
      // Each record takes its live state from its own backend (the store has one record per thread id); a backend
      // this install doesn't have is named in a warning.
      await withHome(makeHome({ CoreBot: [{ threadId: "fake_1", backend: "fake" }, { threadId: "other_1", backend: "other" }, { threadId: "gone_1", backend: "gone" }] }), async () => {
        process.env.GROKBOT_DISPATCHER_BACKEND = "fake";
        const out = await runThreads({ values: { bot: "CoreBot" } });
        assert.deepEqual(out.threads.map((t) => [t.backend, t.status]), [["fake", "idle"], ["other", "unknown"], ["gone", "unknown"]]);
        assert.ok(out.warnings.some((w) => /"gone" backend is not one/.test(w)), out.warnings.join("; "));
      });
      // A bot with threads on another backend only: that backend's failure fails the command too.
      await withHome(makeHome({ CoreBot: [{ threadId: "down_1", backend: "down" }] }), async () => {
        process.env.GROKBOT_DISPATCHER_BACKEND = "fake";
        await assert.rejects(runThreads({ values: { bot: "CoreBot" } }), /down backend unreachable/);
      });
      // A bot with threads on the selected backend only: its failure fails the command, as before.
      await withHome(makeHome({ CoreBot: [{ threadId: "down_1", backend: "down" }] }), async () => {
        process.env.GROKBOT_DISPATCHER_BACKEND = "down";
        await assert.rejects(runThreads({ values: { bot: "CoreBot" } }), /down backend unreachable/);
      });
    } finally {
      for (const remove of removers) remove();
    }
  });
});

describe("a restarted watcher's lanes take only their own backend's last-seen times", () => {
  const T1 = "2026-10-21T10:00:00.000Z";
  const T2 = "2026-10-21T10:10:00.000Z";

  it("a record that names no backend is t3's; one that does keeps it, and other lanes are under backends", () => {
    const old = { pid: 1, lastPollAt: T2, backends: { fake: { lastPollAt: T1 } } };
    assert.equal(previousSeenAt(seenByBackend(old, "t3")), T2);
    assert.equal(previousSeenAt(seenByBackend(old, "fake")), T1);
    // The fake backend was selected then: t3's times are not its.
    const fakeSelected = { pid: 1, backend: "fake", lastPollAt: T1, backends: { t3: { lastPollAt: T2 } } };
    assert.equal(previousSeenAt(seenByBackend(fakeSelected, "fake")), T1);
    assert.equal(previousSeenAt(seenByBackend(fakeSelected, "t3")), T2);
    assert.equal(seenByBackend(old, "beta"), null);
    assert.equal(seenByBackend(null, "t3"), null);
  });

  it("watch.last.json keeps which backend its own fields are about", async () => {
    const lastFile = path.join(mkdtempSync(path.join(tmpdir(), "gd-last-")), "watch.last.json");
    recordLastWatcher({ pid: 7, backend: "fake", lastPollAt: T1, backends: { t3: { lastPollAt: T2, stream: "connected" } } }, { lastFile });
    const last = readLastWatcher({ lastFile });
    assert.equal(previousSeenAt(seenByBackend(last, "fake")), T1);
    assert.equal(previousSeenAt(seenByBackend(last, "t3")), T2);
  });
});

describe("the watcher runs one lane per backend with tracked threads", () => {
  /** A worker-like stub: only what the lane set looks at. */
  const stub = (backend, { events = true } = {}) => ({ backend, supports: (g) => g !== "events" || events });

  it("the selected backend's lane always runs; another backend gets one once it has a tracked thread", () => {
    const opened = [];
    const logs = [];
    const workers = { alpha: stub("alpha"), quiet: stub("quiet", { events: false }) };
    const set = createLaneSet({
      primary: stub("t3"),
      openLane: (worker, opts) => (opened.push([worker.backend, opts.lateStart]), { backend: worker.backend }),
      workerFor: (name) => workers[name] ?? null,
      log: (event, fields) => logs.push([event, fields.backend]),
    });
    assert.deepEqual([...set.lanes.keys()], ["t3"]);
    assert.equal(set.primary.backend, "t3");
    const tracked = [
      { bot: "CoreBot", threadId: THREAD_ID, backend: "t3" },
      { bot: "CoreBot", threadId: "a1", backend: "alpha" },
      { bot: "GuideBot", threadId: "a2", backend: "alpha" },
      { bot: "GuideBot", threadId: "g1", backend: "ghost" },
      { bot: "GuideBot", threadId: "q1", backend: "quiet" },
    ];
    assert.deepEqual(set.addFor(tracked, { lateStart: false }).map((l) => l.backend), ["alpha"]);
    // Nothing new on the next look; a backend that showed up since starts late.
    assert.deepEqual(set.addFor(tracked, { lateStart: true }), []);
    workers.beta = stub("beta");
    assert.deepEqual(set.addFor([...tracked, { bot: "KitBot", threadId: "b1", backend: "beta" }], { lateStart: true }).map((l) => l.backend), ["beta"]);
    assert.deepEqual(opened, [["t3", false], ["alpha", false], ["beta", true]]);
    assert.deepEqual([...set.lanes.keys()], ["t3", "alpha", "beta"]);
    // A backend it doesn't have, or one without an event feed: no lane, logged once.
    assert.deepEqual(logs, [["backend-unknown", "ghost"], ["backend-unsupported", "quiet"]]);
  });

  it("each lane is fed only its own backend's threads, and keeps its own state file", async () => {
    const tracked = [
      { bot: "CoreBot", threadId: "a1", backend: "alpha" },
      { bot: "CoreBot", threadId: "b1", backend: "beta" },
      { bot: "CoreBot", threadId: "legacy", backend: "t3" },
    ];
    assert.deepEqual(ownThreads(tracked, "alpha").map((t) => t.threadId), ["a1"]);
    const thread = (id) => ({ id, projectId: "p", title: `T ${id}`, status: "completed", latestRunId: `run_${id}`, latestRunCompletedAt: AFTER, pendingRuntimeRequest: null });
    // Every lane sees all three threads in its feed: only the tracked records decide which are its own.
    const shell = { threads: ["a1", "b1", "legacy"].map(thread) };
    await withHome(makeHome(), async () => {
      const lanes = ["alpha", "beta"].map((name) => {
        const logs = [];
        const backend = {
          name,
          connect: async () => ({}),
          events: Object.fromEntries(CAPABILITIES.events.map((m) => [m, async () => null])),
        };
        backend.events.pendingWork = () => [];
        backend.events.worktreeSignals = async () => null;
        const lane = createLane({
          worker: openWorker({ backend }),
          primary: name === "alpha",
          status: {},
          report: () => {},
          readTracked: () => tracked,
          lateStart: true,
          startedAt: T0,
          previousSeenAt: null,
          log: (event, fields = {}) => logs.push({ event, ...fields }),
          canSend: () => true,
          ownsState: () => true,
          excludePids: () => [process.pid],
          dryRun: true,
        });
        return { name, lane, logs };
      });
      for (const { lane } of lanes) {
        lane.core.applyHttpSnapshot(shell);
        await lane.core.evaluate();
        lane.core.flushPersist();
      }
      for (const { name, lane, logs } of lanes) {
        const own = name === "alpha" ? "a1" : "b1";
        assert.equal(lane.core.stats.trackedThreads, 1, name);
        assert.deepEqual(logs.filter((l) => l.event === "notify-dry-run").map((l) => l.payload.threadId), [own], name);
        assert.deepEqual(Object.keys(readNotifyState({ backend: name }).state.threads), [own], name);
      }
      assert.equal(existsSync(notifyStatePath()), false, "the t3 state file is not touched by other lanes");
    });
  });
});
