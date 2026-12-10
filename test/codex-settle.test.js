// Settling a Codex session archives its thread in the ChatGPT app and unsettling (Reactivate) unarchives it
// (lib/backend/codex/settle.js); the release trick (writer.js) never leaves a settled thread unarchived; a settled
// thread is still read; and the store's one-time migration queues the sessions settled before this for archiving.
// The daemon is a stand-in on a real Unix socket (test/helpers/fake-codex-daemon.js) whose archive behaviour is
// Codex 0.165.0's; the data folder is a decoy home. No real Codex home or daemon is touched.
import { after, afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { codexBackend } from "../lib/backend/codex/backend.js";
import { threadIdOf } from "../lib/backend/codex/ids.js";
import { createCodexStream, RELEASE_CONCURRENCY } from "../lib/backend/codex/live.js";
import { settleSession, unsettleSession } from "../lib/backend/codex/settle.js";
import { compactThread, launchThread, sendPrompt, stopSession } from "../lib/backend/codex/session-ops.js";
import { withArchiveLock } from "../lib/backend/codex/writer.js";
import { openWorker } from "../lib/backend/index.js";
import { SESSION_TICK_MS } from "../lib/sessions/session-feed.js";
import { findSession, markSession, recordSession, updateSessions } from "../lib/state/session-registry.js";
import { updateTakeover } from "../lib/state/takeover-store.js";
import { storeSummary, upsertThread } from "../lib/state/thread-store.js";
import { CODEX_SETTLED_ARCHIVE_MIGRATION, ensureThreadStore, queueSettledCodexArchives } from "../lib/state/thread-store-migrate.js";
import { migrateBackupDir, sessionRegistryPath } from "../lib/paths.js";
import { withHome } from "./cli-env.js";
import { BOT_ID, codexUuid } from "./fixtures.js";
import { archiveAwareHandlers, startFakeDaemon } from "./helpers/fake-codex-daemon.js";
import { fakeTimers } from "./helpers/fake-timers.js";
import { guardChildProcesses } from "./helpers/child-guard.js";

guardChildProcesses();

const tick = () => new Promise((r) => setTimeout(r, 5));
async function until(cond, what, step = tick) {
  for (let i = 0; i < 400 && !(await cond()); i++) await step();
  assert.ok(await cond(), what);
}

const homes = [];
after(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});
function newHome() {
  const home = mkdtempSync(path.join(tmpdir(), "gd-codex-settle-"));
  homes.push(home);
  mkdirSync(path.join(home, ".grokbot-dispatcher"), { recursive: true });
  return home;
}

/** CODEX_HOME at the fake daemon, and no real `codex` to start (a test never reaches the user's daemon). */
async function withCodexHome(daemon, fn) {
  const saved = { home: process.env.CODEX_HOME, bin: process.env.GROKBOT_DISPATCHER_CODEX_BIN };
  process.env.CODEX_HOME = daemon.home;
  process.env.GROKBOT_DISPATCHER_CODEX_BIN = path.join(daemon.home, "no-codex-here");
  try {
    return await fn();
  } finally {
    for (const [k, v] of [["CODEX_HOME", saved.home], ["GROKBOT_DISPATCHER_CODEX_BIN", saved.bin]]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const unreachable = async () => {
  throw Object.assign(new Error("Can't reach the Codex app-server daemon: the Codex app-server daemon is not running"), { code: "codex-unreachable" });
};

describe("settling a Codex session archives it in the ChatGPT app", () => {
  let daemon;
  /** The daemon's threads, by Codex id. */
  let threads;
  beforeEach(async () => {
    threads = {};
    daemon = await startFakeDaemon({ handlers: { ...archiveAwareHandlers(threads), "turn/start": () => ({ turn: { id: "turn-2", status: "inProgress" } }) } });
  });
  afterEach(() => daemon.close());

  const seed = (n, { state = "idle", status = "idle", archived = false } = {}) => {
    const threadId = threadIdOf(codexUuid(n));
    threads[codexUuid(n)] = { status: { type: status }, archived, goal: null };
    upsertThread({ bot: BOT_ID, threadId, backend: "codex", title: "fix tests", createdAt: "2026-10-29T09:00:00.000Z" });
    recordSession({ bot: BOT_ID, backend: "codex", threadId, sessionId: codexUuid(n), state });
    return threadId;
  };
  const worker = () => openWorker({ backend: codexBackend });
  /** The turn's end as the watcher records it (the record's other fields, the pending archive too, kept). */
  const idle = (threadId) =>
    updateSessions((s) => {
      s[threadId].state = "idle";
    });
  const count = (method, n) => daemon.callsOf(method).filter((p) => p.threadId === codexUuid(n)).length;
  const watch = () => {
    const timers = fakeTimers();
    const stream = createCodexStream({ timers, onValues: () => {} });
    const step = async () => {
      await timers.advance(SESSION_TICK_MS);
      await tick();
    };
    stream.start();
    return { stream, step };
  };

  it("settle archives the thread; it is still read and listed as settled; unsettle unarchives it", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        const threadId = seed(1);
        const out = await worker().organize.settle(threadId);
        assert.deepEqual(out, { settled: true, app: { archived: true } });
        assert.equal(threads[codexUuid(1)].archived, true);
        assert.ok(findSession(threadId).settledAt);
        // Archived in the app, still read by the bot and listed (the Settled tab reads threads.list) as settled.
        const read = await codexBackend.messages.read({ bot: BOT_ID }, threadId, {});
        assert.equal(read.view.settled, true);
        assert.doesNotMatch(read.view.mode, /could not be read/, "its turns read, not the fallback");
        assert.equal((await codexBackend.threads.list()).find((t) => t.id === threadId).settled, true);
        // Settling again changes nothing and fails nothing.
        assert.deepEqual(await worker().organize.settle(threadId), { settled: true, app: { archived: true } });
        assert.equal(threads[codexUuid(1)].archived, true);

        assert.deepEqual(await worker().organize.unsettle(threadId), { settled: false, app: { archived: false } });
        assert.equal(threads[codexUuid(1)].archived, false);
        assert.equal(findSession(threadId).settledAt, undefined);
        assert.deepEqual(await worker().organize.unsettle(threadId), { settled: false, app: { archived: false } }, "again: a no-op");
      }),
    );
  });

  it("archive and unarchive are refused on codex: settle and unsettle do that now", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        const threadId = seed(2);
        await assert.rejects(worker().organize.archive(threadId), { code: "unsupported-capability", message: /use `settle`/ });
        await assert.rejects(worker().organize.unarchive(threadId), { code: "unsupported-capability", message: /use `unsettle`/ });
        assert.equal(count("thread/archive", 2), 0);
      }),
    );
  });

  it("settled while a turn runs: not archived then (that would interrupt it), but by the watcher once the turn ends, for good", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        const threadId = seed(3, { state: "busy", status: "active" });
        const out = await worker().organize.settle(threadId);
        assert.equal(out.app.archived, false);
        assert.equal(out.app.pending, true);
        assert.equal(out.app.reason, "turn-running");
        assert.equal(count("thread/archive", 3), 0, "the running turn is left alone");

        const { stream, step } = watch();
        for (let i = 0; i < 3; i++) await step();
        assert.equal(count("thread/archive", 3), 0, "not while the turn runs");
        // The turn ends.
        threads[codexUuid(3)].status = { type: "idle" };
        idle(threadId);
        await until(() => threads[codexUuid(3)].archived, "archived once the turn ended", step);
        await until(() => !findSession(threadId).codex?.releaseAfterTurn, "nothing left pending", step);
        for (let i = 0; i < 5; i++) await step();
        assert.equal(count("thread/archive", 3), 1, "once");
        assert.equal(count("thread/unarchive", 3), 0, "never unarchived: it is settled");
        stream.stop();
      }),
    );
  });

  it("settled while the daemon is out of reach: marked now, archived by the watcher once it connects", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        const threadId = seed(4);
        const out = await settleSession({}, threadId, { connect: unreachable });
        assert.equal(out.settled, true);
        assert.equal(out.app.pending, true);
        assert.match(out.app.error, /not running/);
        assert.ok(findSession(threadId).settledAt);
        assert.equal(threads[codexUuid(4)].archived, false);

        const { stream, step } = watch();
        await until(() => threads[codexUuid(4)].archived, "archived on the next connection", step);
        await until(() => !findSession(threadId).codex?.releaseAfterTurn, "nothing left pending", step);
        stream.stop();
      }),
    );
  });

  it("settled while another app (the ChatGPT app) has the thread open: archived by the watcher once that app lets go", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        const threadId = seed(12, { status: "notLoaded" });
        const archive = daemon.handlers["thread/archive"];
        let heldElsewhere = true;
        // As Codex 0.165.0 answers while another app-server on the same Codex home has the thread loaded.
        daemon.handlers["thread/archive"] = (params, conn) => {
          if (heldElsewhere) throw Object.assign(new Error(`thread ${params.threadId} already has an active writer`), { rpcCode: -32600 });
          return archive(params, conn);
        };
        const out = await settleSession({}, threadId);
        assert.deepEqual([out.app.archived, out.app.pending, out.app.reason], [false, true, "in-use"]);
        const { stream, step } = watch();
        await until(() => daemon.callsOf("thread/archive").length >= 2, "tried again while the app holds it", step);
        assert.equal(findSession(threadId).codex?.releaseAfterTurn, true, "still pending, not dropped");
        heldElsewhere = false;
        await until(() => threads[codexUuid(12)].archived, "archived once the app let go", step);
        await until(() => !findSession(threadId).codex?.releaseAfterTurn, "nothing left pending", step);
        stream.stop();
      }),
    );
  });

  it("taking over a settled thread the daemon still has loaded archives it for good, never archive-and-unarchive", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        const threadId = seed(5, { status: "idle" });
        markSession(threadId, "settledAt", true);
        threads[codexUuid(5)].goal = { objective: "ship it" };
        updateTakeover(threadId, () => ({ bot: BOT_ID, state: "taken-over", at: new Date().toISOString() }));
        const out = await codexBackend.handoff.release({}, threadId);
        assert.equal(out.released, true);
        assert.equal(threads[codexUuid(5)].archived, true);
        assert.equal(count("thread/unarchive", 5), 0);
      }),
    );
  });

  it("settled while a takeover's release is archiving it: archived after the release's unarchive, for good", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        const threadId = seed(6, { status: "idle" });
        const archive = daemon.handlers["thread/archive"];
        let settling;
        // The settle comes while the release has the thread archived: it waits for the release to finish.
        daemon.handlers["thread/archive"] = (params, conn) => {
          const res = archive(params, conn);
          if (count("thread/archive", 6) === 1) settling = settleSession({}, threadId);
          return res;
        };
        updateTakeover(threadId, () => ({ bot: BOT_ID, state: "taken-over", at: new Date().toISOString() }));
        await codexBackend.handoff.release({}, threadId);
        assert.equal(count("thread/unarchive", 6), 1, "the release unarchived it");
        assert.equal((await settling).app.archived, true);
        assert.equal(threads[codexUuid(6)].archived, true, "and the settle archived it after: it is settled");
      }),
    );
  });

  it("reactivated while the settle is archiving it: unarchived after, so the app matches the mark", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        const threadId = seed(7, { status: "idle" });
        const archive = daemon.handlers["thread/archive"];
        let unsettling;
        daemon.handlers["thread/archive"] = (params, conn) => {
          // Reactivated while this archive is on its way: the unsettle waits for it, then unarchives.
          if (count("thread/archive", 7) === 1) unsettling = unsettleSession({}, threadId);
          return archive(params, conn);
        };
        assert.equal((await settleSession({}, threadId)).app.archived, true);
        assert.deepEqual(await unsettling, { settled: false, app: { archived: false } });
        assert.equal(findSession(threadId).settledAt, undefined);
        assert.equal(threads[codexUuid(7)].archived, false);
      }),
    );
  });

  it("a send and a settle at once: the archive never lands on the turn the send started (Codex review)", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        // The send starts its turn first, slowly; the settle comes meanwhile and must wait for it.
        const threadId = seed(13, { status: "notLoaded" });
        let startTurn;
        const turnStarted = new Promise((r) => {
          startTurn = r;
        });
        daemon.handlers["turn/start"] = async ({ threadId: sid }) => {
          await turnStarted;
          threads[sid].status = { type: "active" };
          return { turn: { id: "turn-2", status: "inProgress" } };
        };
        const sent = sendPrompt({ bot: BOT_ID }, threadId, "go on");
        await until(() => daemon.callsOf("turn/start").length === 1, "the send is starting its turn");
        const settled = settleSession({}, threadId);
        for (let i = 0; i < 5; i++) await tick();
        assert.equal(count("thread/archive", 13), 0, "the settle waits for the send");
        startTurn();
        await sent;
        const out = await settled;
        assert.equal(out.app.reason, "turn-running", "it sees the turn the send started and leaves it running");
        assert.equal(count("thread/archive", 13), 0);
        assert.equal(threads[codexUuid(13)].status.type, "active");

        // The settle first, slowly; a send into the (now settled) session comes meanwhile and reactivates it after.
        const otherId = seed(14, { status: "idle" });
        let archiveNow;
        const archiving = new Promise((r) => {
          archiveNow = r;
        });
        const archive = daemon.handlers["thread/archive"];
        daemon.handlers["thread/archive"] = async (params, conn) => {
          await archiving;
          return archive(params, conn);
        };
        daemon.handlers["turn/start"] = ({ threadId: sid }) => {
          threads[sid].status = { type: "active" };
          return { turn: { id: "turn-3", status: "inProgress" } };
        };
        const settling = settleSession({}, otherId);
        await until(() => count("thread/archive", 14) === 1, "the settle is archiving");
        const sending = sendPrompt({ bot: BOT_ID }, otherId, "one more");
        for (let i = 0; i < 5; i++) await tick();
        assert.equal(count("turn/start", 14), 0, "the send waits for the archive");
        archiveNow();
        assert.equal((await settling).app.archived, true);
        assert.equal((await sending).reactivated, true);
        assert.equal(threads[codexUuid(14)].archived, false);
        assert.equal(threads[codexUuid(14)].status.type, "active", "its turn runs, not interrupted");
        assert.equal(findSession(otherId).settledAt, undefined);
      }),
    );
  });

  it("compact, the low-usage pause's message and launch's first turn hold the lock too: a settle waits for them (Codex review)", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        /** Run `start` (which reaches `method` on the daemon, held there), settle meanwhile, then let it go. */
        const race = async (n, method, start, threadIdOfRun = () => threadIdOf(codexUuid(n))) => {
          let go;
          const held = new Promise((r) => {
            go = r;
          });
          const before = daemon.handlers[method];
          daemon.handlers[method] = async (params, conn) => {
            await held;
            threads[params.threadId].status = { type: "active" };
            return before ? before(params, conn) : {};
          };
          const running = start();
          await until(() => count(method, n) === 1, `${method} sent`);
          const settling = settleSession({}, threadIdOfRun());
          for (let i = 0; i < 5; i++) await tick();
          assert.equal(count("thread/archive", n), 0, `the settle waits for ${method}`);
          go();
          await running;
          const out = await settling;
          daemon.handlers[method] = before;
          assert.equal(out.app.reason, "turn-running", `it leaves what ${method} started running`);
          assert.equal(count("thread/archive", n), 0);
        };
        const compactId = seed(17, { status: "notLoaded" });
        await race(17, "thread/compact/start", () => compactThread({}, compactId));
        const pauseId = seed(18, { status: "notLoaded" });
        await race(18, "turn/start", () => codexBackend.events.message({}, pauseId, { text: "pausing for usage", messageId: "m1" }));
        // A launch: the thread exists in Codex once thread/start answers, the session is recorded under the lock.
        daemon.handlers["thread/start"] = () => {
          threads[codexUuid(19)] = { status: { type: "idle" }, archived: false };
          return { thread: { id: codexUuid(19) } };
        };
        const worktree = mkdtempSync(path.join(tmpdir(), "gd-codex-wt-"));
        homes.push(worktree);
        const spec = { title: "new work", modelSelection: { model: "gpt-test" }, workspace: { type: "worktree", path: worktree, branch: "corebot/x" }, prompt: "start" };
        await race(19, "turn/start", () => launchThread({ bot: BOT_ID }, spec));
      }),
    );
  });

  it("stop keeps a settled session's archive pending when it can't archive it, and waits for the lock only until its deadline (Codex review)", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        const threadId = seed(20, { status: "notLoaded" });
        const archive = daemon.handlers["thread/archive"];
        let heldElsewhere = true;
        daemon.handlers["thread/archive"] = (params, conn) => {
          if (heldElsewhere) throw Object.assign(new Error(`thread ${params.threadId} already has an active writer`), { rpcCode: -32600 });
          return archive(params, conn);
        };
        assert.equal((await settleSession({}, threadId)).app.reason, "in-use");
        await stopSession({}, threadId);
        assert.equal(findSession(threadId).codex?.releaseAfterTurn, true, "still pending after stop");
        heldElsewhere = false;
        const { stream, step } = watch();
        await until(() => threads[codexUuid(20)].archived, "archived by the watcher once the app let go", step);
        stream.stop();

        // A send holding the session's lock (a slow daemon): stop gives up on the release at its deadline.
        const otherId = seed(21, { status: "idle" });
        let letGo;
        const holding = withArchiveLock(otherId, () => new Promise((r) => (letGo = r)));
        await tick();
        const startedAt = Date.now();
        const out = await stopSession({}, otherId, { stopReleaseWaitMs: 300 });
        assert.ok(Date.now() - startedAt < 5_000, "stop didn't wait out the lock");
        assert.equal(out.released, false);
        letGo();
        await holding;
      }),
    );
  });

  it("settled (Codex out of reach) while a takeover's release runs: the release archives it, its pending archive isn't lost (Codex review)", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        const threadId = seed(22, { status: "idle" });
        let goOn;
        const asked = new Promise((r) => {
          goOn = r;
        });
        const goal = daemon.handlers["thread/goal/get"];
        // The release has read the thread unsettled and asks about its goal; the settle comes meanwhile.
        daemon.handlers["thread/goal/get"] = async (params, conn) => {
          await asked;
          return goal(params, conn);
        };
        updateTakeover(threadId, () => ({ bot: BOT_ID, state: "taken-over", at: new Date().toISOString() }));
        const releasing = codexBackend.handoff.release({}, threadId);
        await until(() => count("thread/goal/get", 22) === 1, "the release asks about the goal");
        assert.equal((await settleSession({}, threadId, { connect: unreachable })).app.pending, true);
        goOn();
        await releasing;
        assert.ok(findSession(threadId).settledAt);
        assert.ok(threads[codexUuid(22)].archived || findSession(threadId).codex?.releaseAfterTurn === true, "archived, or still owed");
        assert.equal(threads[codexUuid(22)].archived, true, "the release archived it once it saw the settle");
        assert.equal(findSession(threadId).codex?.releaseAfterTurn ?? false, false, "nothing left pending: it is done");
      }),
    );
  });

  it("an unsettle and a settle at once: the later one stands in the app, never settled and unarchived (Codex review)", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        const threadId = seed(15, { status: "notLoaded" });
        await settleSession({}, threadId);
        let unarchiveNow;
        const unarchiving = new Promise((r) => {
          unarchiveNow = r;
        });
        const unarchive = daemon.handlers["thread/unarchive"];
        daemon.handlers["thread/unarchive"] = async (params, conn) => {
          await unarchiving;
          return unarchive(params, conn);
        };
        const unsettling = unsettleSession({}, threadId);
        await until(() => count("thread/unarchive", 15) === 1, "the unsettle is unarchiving");
        // Settled again while that unarchive is on its way.
        const settling = settleSession({}, threadId);
        for (let i = 0; i < 5; i++) await tick();
        unarchiveNow();
        await unsettling;
        assert.equal((await settling).app.archived, true);
        assert.ok(findSession(threadId).settledAt);
        assert.equal(threads[codexUuid(15)].archived, true, "settled last: archived");
      }),
    );
  });

  it("a stopped session settled while Codex is out of reach is still archived by the watcher (Codex review)", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        const threadId = seed(16, { state: "stopped", status: "notLoaded" });
        assert.equal((await settleSession({}, threadId, { connect: unreachable })).app.pending, true);
        const { stream, step } = watch();
        await until(() => threads[codexUuid(16)].archived, "archived", step);
        await until(() => !findSession(threadId).codex?.releaseAfterTurn, "nothing left pending", step);
        assert.equal(count("thread/resume", 16), 0, "a stopped session is never followed");
        stream.stop();
      }),
    );
  });

  it("unsettle with the daemon out of reach fails and leaves the session settled (its thread still archived)", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        const threadId = seed(8);
        await settleSession({}, threadId);
        await assert.rejects(unsettleSession({}, threadId, { connect: unreachable }), { code: "codex-unreachable" });
        assert.ok(findSession(threadId).settledAt);
        // Connected, but the unarchive doesn't get an answer: settled again, the archive asked for again.
        const timeout = async () => {
          const { connectDaemon } = await import("../lib/backend/codex/daemon.js");
          const conn = await connectDaemon();
          return { ...conn, request: (m, p) => (m === "thread/unarchive" ? Promise.reject(Object.assign(new Error("timed out"), { code: "codex-timeout" })) : conn.request(m, p)), close: () => conn.close() };
        };
        await assert.rejects(unsettleSession({}, threadId, { connect: timeout }), /stays settled/);
        assert.ok(findSession(threadId).settledAt);
        assert.equal(findSession(threadId).codex?.releaseAfterTurn, true);
      }),
    );
  });

  it("a send into a settled session reactivates it first (unarchived, then the turn), as a send unsettles a T3 thread", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        const threadId = seed(9);
        await settleSession({}, threadId);
        const out = await sendPrompt({ bot: BOT_ID }, threadId, "one more thing");
        assert.equal(out.reactivated, true);
        assert.equal(findSession(threadId).settledAt, undefined);
        assert.equal(threads[codexUuid(9)].archived, false);
        const order = daemon.calls.map((c) => c.method).filter((m) => ["thread/unarchive", "thread/resume", "turn/start"].includes(m));
        assert.deepEqual(order, ["thread/unarchive", "thread/resume", "turn/start"]);
      }),
    );
  });

  it("a command that loads a thread archived in the app (by the user, not settled) fails as session-archived, nothing sent", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        const threadId = seed(10, { archived: true, status: "notLoaded" });
        await assert.rejects(sendPrompt({ bot: BOT_ID }, threadId, "hello"), { code: "session-archived", message: /archived in the ChatGPT app/ });
        await assert.rejects(compactThread({}, threadId), { code: "session-archived" });
        assert.equal(daemon.callsOf("turn/start").length, 0);
        assert.equal(threads[codexUuid(10)].archived, true, "the user's archive is left as it is");
      }),
    );
  });

  it("a settled thread Codex refuses to archive (deleted there) is said once, and the watcher doesn't keep trying", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        const threadId = seed(11, { state: "busy", status: "active" });
        assert.equal((await settleSession({}, threadId)).app.pending, true);
        delete threads[codexUuid(11)];
        idle(threadId);
        const { stream, step } = watch();
        await until(() => !findSession(threadId).codex?.releaseAfterTurn, "the pending archive is dropped", step);
        const tries = daemon.callsOf("thread/archive").length;
        for (let i = 0; i < 40; i++) await step();
        assert.equal(daemon.callsOf("thread/archive").length, tries, "not tried again");
        stream.stop();
      }),
    );
  });
});

describe("the one-time archive of codex sessions settled before settling archived them", () => {
  const rec = (n, o = {}) => ({ bot: BOT_ID, backend: "codex", threadId: threadIdOf(codexUuid(n)), sessionId: codexUuid(n), state: "idle", ...o });

  it("backs up the registry, queues only the settled codex sessions the bots launched, and runs once", async () => {
    await withHome(newHome(), async () => {
      upsertThread({ bot: BOT_ID, threadId: "th_1", backend: "t3", createdAt: "2026-10-29T09:00:00.000Z" });
      for (const n of [1, 2, 3, 4]) recordSession(rec(n));
      recordSession({ bot: BOT_ID, backend: "claude", threadId: "claude-s1", sessionId: "claude-s1", state: "idle" });
      for (const id of [threadIdOf(codexUuid(1)), threadIdOf(codexUuid(2)), threadIdOf(codexUuid(4)), "claude-s1"]) markSession(id, "settledAt", true);
      // Deleted in Codex: nothing to archive.
      updateSessions((s) => {
        s[threadIdOf(codexUuid(4))].goneAt = "2026-10-29T10:00:00.000Z";
      });
      const before = readFileSync(sessionRegistryPath(), "utf8");

      const result = queueSettledCodexArchives();
      assert.equal(result.name, CODEX_SETTLED_ARCHIVE_MIGRATION);
      assert.equal(result.queued, 2);
      assert.equal(readFileSync(path.join(result.backup, "cli-sessions.json"), "utf8"), before, "a byte-for-byte backup");
      assert.ok(result.backup.startsWith(migrateBackupDir()));
      const pending = (id) => findSession(id).codex?.releaseAfterTurn === true;
      assert.deepEqual(
        [1, 2, 3, 4].map((n) => pending(threadIdOf(codexUuid(n)))),
        [true, true, false, false],
        "settled codex sessions only, not one gone",
      );
      assert.equal(pending("claude-s1"), false);
      assert.deepEqual(storeSummary().migrations.find((m) => m.name === CODEX_SETTLED_ARCHIVE_MIGRATION), result);

      // Once: a session settled later is left to its own settle.
      markSession(threadIdOf(codexUuid(3)), "settledAt", true);
      assert.equal(queueSettledCodexArchives(), null);
      ensureThreadStore();
      assert.equal(pending(threadIdOf(codexUuid(3))), false);
      assert.equal(readdirSync(migrateBackupDir()).filter((f) => f.endsWith(CODEX_SETTLED_ARCHIVE_MIGRATION)).length, 1);
    });
  });

  it("nothing settled: recorded, nothing backed up; no registry yet: nothing written at all", async () => {
    await withHome(newHome(), async () => {
      upsertThread({ bot: BOT_ID, threadId: "th_1", backend: "t3", createdAt: "2026-10-29T09:00:00.000Z" });
      assert.equal(queueSettledCodexArchives(), null, "no registry");
      assert.equal(storeSummary().migrations.length, 0);
      recordSession(rec(1));
      const result = queueSettledCodexArchives();
      assert.deepEqual([result.queued, result.backup], [0, null]);
      assert.equal(existsSync(migrateBackupDir()), false);
    });
  });

  it("the watcher then archives the queued sessions, a few at a time, each once", async () => {
    const threads = {};
    const daemon = await startFakeDaemon({ handlers: archiveAwareHandlers(threads) });
    let inFlight = 0;
    let most = 0;
    const archive = daemon.handlers["thread/archive"];
    daemon.handlers["thread/archive"] = async (params, conn) => {
      most = Math.max(most, ++inFlight);
      await tick();
      inFlight--;
      return archive(params, conn);
    };
    try {
      await withHome(newHome(), () =>
        withCodexHome(daemon, async () => {
          upsertThread({ bot: BOT_ID, threadId: "th_1", backend: "t3", createdAt: "2026-10-29T09:00:00.000Z" });
          const ns = Array.from({ length: RELEASE_CONCURRENCY * 2 + 1 }, (_, i) => 20 + i);
          for (const n of ns) {
            threads[codexUuid(n)] = { status: { type: "notLoaded" }, archived: n === 20 };
            recordSession(rec(n));
            markSession(threadIdOf(codexUuid(n)), "settledAt", true);
          }
          assert.equal(queueSettledCodexArchives().queued, ns.length);
          const timers = fakeTimers();
          const stream = createCodexStream({ timers, onValues: () => {} });
          const step = async () => {
            await timers.advance(SESSION_TICK_MS);
            await tick();
          };
          stream.start();
          await until(() => ns.every((n) => !findSession(threadIdOf(codexUuid(n))).codex?.releaseAfterTurn), "every queued archive done", step);
          stream.stop();
          assert.ok(ns.every((n) => threads[codexUuid(n)].archived), "every one archived (one was already)");
          assert.ok(most <= RELEASE_CONCURRENCY, `at most ${RELEASE_CONCURRENCY} at once (saw ${most})`);
          assert.equal(daemon.callsOf("thread/unarchive").length, 0);
          for (const n of ns) assert.ok(daemon.callsOf("thread/archive").filter((p) => p.threadId === codexUuid(n)).length <= 1, "each once");
        }),
      );
    } finally {
      await daemon.close();
    }
  });
});
