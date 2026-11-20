import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { isBareThreadId, ownThreadId, parseProjectThreadId, sameThreadId, sameThreadIds } from "../lib/thread-id-forms.js";
import { resolveThreadId } from "../lib/backend/t3/thread-id.js";
import { openThreadWorker } from "../lib/backend/index.js";
import { assertBotMayUseThread } from "../lib/state/thread-access.js";
import { getThread, listThreads, storeSummary, upsertThread } from "../lib/state/thread-store.js";
import { ensureThreadStore, mergeTwinThreads } from "../lib/state/thread-store-migrate.js";
import { readTakeovers, updateTakeover } from "../lib/state/takeover-store.js";
import { threadStorePaths } from "../lib/paths.js";
import { cliEnv, withHome } from "./cli-env.js";
import { runCli as spawnCli } from "./setup-ui-helpers.js";
import { BOT_ID, OTHER_BOT_ID, OTHER_PROJECT_UUID, OTHER_THREAD_UUID, PROJECT_UUID, THREAD_ID, THREAD_UUID, threadKey } from "./fixtures.js";

const BARE = THREAD_UUID;
const FULL = THREAD_ID;
const OTHER_FULL = threadKey(OTHER_PROJECT_UUID, THREAD_UUID);
const T0 = "2026-10-20T08:00:00.000Z";
const T1 = "2026-10-21T08:00:00.000Z";

/** The CLI's one JSON line, parsed. */
async function runCli(args, env) {
  const out = await spawnCli(args, env);
  let json = null;
  try {
    json = JSON.parse(out.stdout.trim().split("\n").pop() ?? "");
  } catch {
    json = null;
  }
  return { ...out, json };
}

const log = (ids) => () => ids.map((threadId) => ({ threadId }));
const noStore = () => [];

describe("the two forms of a T3 thread id", () => {
  it("tells a bare id from a project one and gives a thread's own id", () => {
    assert.deepEqual(parseProjectThreadId(FULL), { projectId: PROJECT_UUID, own: THREAD_UUID });
    assert.equal(parseProjectThreadId(BARE), null);
    assert.equal(parseProjectThreadId("thread:delegated:x"), null);
    assert.equal(parseProjectThreadId("thread:project:a:b:c"), null);
    assert.ok(isBareThreadId(BARE) && !isBareThreadId(FULL) && !isBareThreadId(""));
    assert.equal(ownThreadId(FULL), THREAD_UUID);
    assert.equal(ownThreadId(BARE.toUpperCase()), THREAD_UUID);
    assert.equal(ownThreadId("thread:delegated:x"), null);
  });

  it("a bare id and a project id of it are one thread, in any case; two projects' ids are two", () => {
    assert.ok(sameThreadId(BARE, FULL) && sameThreadId(FULL, BARE) && sameThreadId(FULL, BARE.toUpperCase()));
    assert.ok(sameThreadId(FULL, FULL));
    assert.ok(!sameThreadId(BARE, threadKey(PROJECT_UUID, OTHER_THREAD_UUID)));
    assert.ok(!sameThreadId(FULL, OTHER_FULL));
    assert.ok(!sameThreadId("th_1", "th_1x") && !sameThreadId("thread:delegated:x", "thread:delegated:y"));
    assert.deepEqual(sameThreadIds(FULL, [BARE, FULL, OTHER_FULL, null]), [FULL]);
    assert.deepEqual(sameThreadIds(FULL, [BARE, OTHER_FULL]), [BARE]);
  });
});

describe("resolveThreadId takes either form of an id", () => {
  it("a project id of a thread the store has bare is that bare id, without asking T3", async () => {
    const fetchShell = () => assert.fail("the store knows it");
    assert.equal(await resolveThreadId(FULL, { botId: "appbot", readLog: log([BARE]), readStore: noStore, fetchShell }), BARE);
  });

  it("a bare id of a thread the store has under its project id is that project id", async () => {
    const fetchShell = () => assert.fail("the store knows it");
    assert.equal(await resolveThreadId(BARE, { botId: "appbot", readLog: log([FULL]), readStore: noStore, fetchShell }), FULL);
  });

  it("each form of an id the store holds as typed stays as typed", async () => {
    assert.equal(await resolveThreadId(FULL, { botId: "appbot", readLog: log([FULL]), readStore: noStore }), FULL);
    assert.equal(await resolveThreadId(BARE, { botId: "appbot", readLog: log([BARE]), readStore: noStore }), BARE);
  });

  it("another bot's record counts too (--any-thread), and the same id of another project is another thread", async () => {
    assert.equal(await resolveThreadId(FULL, { botId: "appbot", readLog: log([]), readStore: () => [{ threadId: BARE }] }), BARE);
    assert.equal(await resolveThreadId(OTHER_FULL, { botId: "appbot", readLog: log([FULL]), readStore: noStore }), OTHER_FULL);
    // Two project forms of one own id are two threads: a bare typed id can't pick one.
    await assert.rejects(resolveThreadId(BARE, { botId: "appbot", readLog: log([FULL, OTHER_FULL]), readStore: noStore }), /matches 2 threads/);
    assert.equal(await resolveThreadId(FULL, { botId: "appbot", readLog: log([BARE, OTHER_FULL]), readStore: noStore }), BARE);
  });

  it("a thread the store lacks is looked up among T3's: the form T3 holds is the one it gets", async () => {
    const shell = (id) => async () => ({ threads: [{ id }], archivedThreads: [] });
    assert.equal(await resolveThreadId(FULL, { botId: "appbot", readLog: log([]), readStore: noStore, fetchShell: shell(BARE) }), BARE);
    assert.equal(await resolveThreadId(BARE, { botId: "appbot", readLog: log([]), readStore: noStore, fetchShell: shell(FULL) }), FULL);
    assert.equal(await resolveThreadId(FULL, { botId: "appbot", readLog: log([]), readStore: noStore, fetchShell: shell(FULL) }), FULL);
    // Not there under either form: as typed. T3 not answering: as typed too.
    assert.equal(await resolveThreadId(FULL, { botId: "appbot", readLog: log([]), readStore: noStore, fetchShell: shell("elsewhere") }), FULL);
    assert.equal(await resolveThreadId(FULL, { botId: "appbot", readLog: log([]), readStore: noStore, fetchShell: async () => { throw new Error("T3 is down"); } }), FULL);
  });
});

describe("a command about a thread finds it by either form of its id", () => {
  it("openThreadWorker picks the T3 worker and the stored id, for both forms, without asking another backend", async () => {
    for (const stored of [BARE, FULL]) {
      const { dir } = home();
      await withHome(dir, async () => {
        upsertThread({ bot: BOT_ID, threadId: stored, backend: "t3", createdAt: T0 });
        for (const typed of [FULL, BARE]) {
          const { worker, threadId } = await openThreadWorker(typed, { bot: BOT_ID, env: {} });
          assert.equal(worker.backend, "t3");
          assert.equal(threadId, stored, `typed ${typed}, stored ${stored}`);
        }
      });
    }
  });

  function home() {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-idforms-"));
    mkdirSync(path.join(dir, ".grokbot-dispatcher"), { recursive: true });
    return { dir, data: path.join(dir, ".grokbot-dispatcher") };
  }

  it("takeover and handback work on a thread stored bare when given its project id, and the other way round", async () => {
    for (const [stored, typed] of [[BARE, FULL], [FULL, BARE], [BARE, BARE], [FULL, FULL]]) {
      const { dir, data } = home();
      upsertThread({ bot: BOT_ID, threadId: stored, backend: "t3", title: "t", createdAt: T0 }, { dir: data });
      const env = cliEnv(dir);
      const took = await runCli(["takeover", "--bot", BOT_ID, "--thread", typed], env);
      assert.equal(took.json?.ok, true, took.stdout);
      assert.equal(took.json.threadId, stored, `typed ${typed}, stored ${stored}`);
      assert.equal(took.json.takeover.state, "taken-over");
      const back = await runCli(["handback", "--bot", BOT_ID, "--thread", stored === BARE ? FULL : BARE], env);
      assert.equal(back.json?.ok, true, back.stdout);
      assert.equal(back.json.threadId, stored);
      assert.equal(back.json.takeover.state, "handed-back");
    }
  });

  it("the own-thread check passes for either form, and still refuses another bot's thread", async () => {
    const { dir, data } = home();
    upsertThread({ bot: BOT_ID, threadId: BARE, backend: "t3", createdAt: T0 }, { dir: data });
    const env = cliEnv(dir);
    const mine = await runCli(["takeover", "--bot", BOT_ID, "--thread", FULL], env);
    assert.equal(mine.json?.ok, true, mine.stdout);
    const theirs = await runCli(["takeover", "--bot", OTHER_BOT_ID, "--thread", FULL], env);
    assert.equal(theirs.json?.ok, false);
    assert.match(theirs.json.error, /not one of this bot's threads/);
    // With --any-thread it goes through, on the id the store holds (what T3 gets).
    const any = await runCli(["takeover", "--bot", OTHER_BOT_ID, "--thread", FULL, "--any-thread"], env);
    assert.equal(any.json?.ok, true, any.stdout);
    assert.equal(any.json.threadId, BARE);
    assert.throws(() => assertBotMayUseThread(BOT_ID, FULL, {}), /not one of this bot's threads/, "the check itself is on the id it is given: commands resolve first");
  });

  it("settle, unsettle, read, send, compact, interrupt and stop get past the id check for both forms: an unreachable T3 fails after it", async () => {
    const { dir, data } = home();
    upsertThread({ bot: BOT_ID, threadId: BARE, backend: "t3", createdAt: T0 }, { dir: data });
    const env = cliEnv(dir);
    for (const typed of [FULL, BARE]) {
      for (const args of [["settle"], ["unsettle"], ["read"], ["send", "--prompt", "hi"], ["compact"], ["interrupt"], ["stop"]]) {
        const out = await runCli([...args, "--bot", BOT_ID, "--thread", typed], env);
        assert.equal(out.json?.ok, false, out.stdout);
        assert.doesNotMatch(out.json.error, /not one of this bot's threads|--any-thread|No thread matches|requires|--prompt/, `${args[0]} ${typed}: ${out.json.error}`);
      }
    }
  });
});

// Written by hand: upsertThread no longer makes a record under the other form of an id the store has, and the files
// of a version without that check (the ones the merge is for) are what these tests need.
function seedStore(data, records, { sequence = 10 } = {}) {
  const files = threadStorePaths(data);
  mkdirSync(path.dirname(files.active), { recursive: true });
  const threads = {};
  for (const r of records) threads[r.threadId] = { backend: "t3", title: null, ...r };
  writeFileSync(files.active, JSON.stringify({ version: 1, sequence, threads }));
}

describe("one record per thread: writing and loading the thread store", () => {
  const dir = () => mkdtempSync(path.join(tmpdir(), "gd-idforms-store-"));

  it("recording a thread the store has under the other form of its id updates that record, under the id it has", () => {
    const d = dir();
    upsertThread({ bot: BOT_ID, threadId: BARE, backend: "t3", title: "first", createdAt: T0 }, { dir: d });
    const again = upsertThread({ bot: BOT_ID, threadId: FULL, backend: "t3", title: "second", branch: "feat/x", createdAt: T1 }, { dir: d });
    assert.equal(again.threadId, BARE);
    assert.equal(again.title, "second");
    assert.equal(again.createdAt, T0);
    assert.deepEqual(listThreads({}, { dir: d }).map((t) => t.threadId), [BARE]);
    assert.equal(getThread(FULL, { dir: d }), null, "reads are exact: commands resolve the id first");
  });

  it("a bare id that two projects' records could be is no guess: it adds its own record, and neither is changed", () => {
    const d = dir();
    upsertThread({ bot: BOT_ID, threadId: FULL, backend: "t3", title: "p1", createdAt: T0 }, { dir: d });
    upsertThread({ bot: BOT_ID, threadId: OTHER_FULL, backend: "t3", title: "p2", createdAt: T0 }, { dir: d });
    upsertThread({ bot: BOT_ID, threadId: BARE, backend: "t3", title: "bare", createdAt: T1 }, { dir: d });
    assert.deepEqual(listThreads({}, { dir: d }).map((t) => [t.threadId, t.title]).sort(), [[BARE, "bare"], [FULL, "p1"], [OTHER_FULL, "p2"]].sort());
  });

  it("two threads of two projects with ids that only look alike stay two records; another backend's ids are left alone", () => {
    const d = dir();
    upsertThread({ bot: BOT_ID, threadId: FULL, backend: "t3", createdAt: T0 }, { dir: d });
    upsertThread({ bot: BOT_ID, threadId: OTHER_FULL, backend: "t3", createdAt: T0 }, { dir: d });
    upsertThread({ bot: BOT_ID, threadId: BARE, backend: "claude", createdAt: T0 }, { dir: d });
    assert.equal(listThreads({}, { dir: d }).length, 3);
  });

  it("loading merges a bare and a project record of one thread into one, keeping everything either knew", () => {
    const d = dir();
    const takeoverFile = path.join(d, "takeover.json");
    seedStore(d, [
      { threadId: BARE, bot: BOT_ID, title: "first", createdAt: T0, rev: 1, branch: "feat/x", prUrls: ["https://example.com/o/r/pull/1"] },
      { threadId: FULL, bot: BOT_ID, title: "later title", createdAt: T1, rev: 5, projectId: PROJECT_UUID, prUrls: ["https://example.com/o/r/pull/2"], group: "g1" },
    ]);
    updateTakeover(FULL, () => ({ bot: BOT_ID, state: "taken-over", since: T1 }), { takeoverFile });
    const result = mergeTwinThreads({ dir: d, now: () => Date.parse(T1) });
    assert.deepEqual(result.merged, [{ kept: BARE, dropped: FULL }]);
    const all = listThreads({}, { dir: d });
    assert.equal(all.length, 1);
    const [rec] = all;
    assert.equal(rec.threadId, BARE, "the older record's id stands: it is what T3 gave at the launch");
    assert.equal(rec.title, "first");
    assert.equal(rec.createdAt, T0);
    assert.equal(rec.projectId, PROJECT_UUID, "a field only the other had is filled in");
    assert.equal(rec.group, "g1");
    assert.equal(rec.branch, "feat/x");
    assert.deepEqual(rec.prUrls, ["https://example.com/o/r/pull/1", "https://example.com/o/r/pull/2"]);
    assert.deepEqual(Object.keys(readTakeovers({ takeoverFile }).threads), [BARE], "the dropped record's takeover moved to the one that stands");
    assert.equal(readTakeovers({ takeoverFile }).threads[BARE].state, "taken-over");
    // A backup of both files was taken first, and the run is recorded.
    assert.ok(existsSync(result.backup));
    assert.ok(readdirSync(result.backup).length >= 1);
    assert.equal(storeSummary({ dir: d }).migrations.at(-1).name, "thread-id-forms");
    // Nothing left to merge: a second pass changes nothing.
    assert.equal(mergeTwinThreads({ dir: d }), null);
    assert.equal(storeSummary({ dir: d }).migrations.length, 1);
  });

  it("the stop mark goes with the copy that changed last: one reopened since its stop doesn't get the stale mark back", () => {
    const d = dir();
    seedStore(d, [
      { threadId: BARE, bot: BOT_ID, title: "first", createdAt: T0, rev: 1, botStoppedAt: T0 },
      { threadId: FULL, bot: BOT_ID, title: "later", createdAt: T1, rev: 5, reopenedAt: T1 },
    ]);
    mergeTwinThreads({ dir: d, now: () => Date.parse(T1) });
    const [rec] = listThreads({}, { dir: d });
    assert.equal(rec.threadId, BARE);
    assert.equal(rec.botStoppedAt, undefined);
  });

  it("the state of the copy that changed last stands (a thread reopened under one form, settled under the other)", () => {
    const d = dir();
    seedStore(d, [{ threadId: BARE, bot: BOT_ID, createdAt: T0, rev: 1 }]);
    const files = threadStorePaths(d);
    writeFileSync(files.settled, JSON.stringify({ version: 1, sequence: 9, threads: { [FULL]: { threadId: FULL, bot: BOT_ID, backend: "t3", title: null, createdAt: T1, rev: 9, settledAt: T1 } } }));
    mergeTwinThreads({ dir: d });
    const [rec] = listThreads({}, { dir: d });
    assert.equal(rec.threadId, BARE);
    assert.equal(rec.state, "settled");
    assert.equal(rec.settledAt, T1);
  });

  it("an older Active record and a newer Settled twin: the PR links of both survive (the merged record is written before the twin is dropped)", () => {
    const d = dir();
    seedStore(d, [{ threadId: BARE, bot: BOT_ID, createdAt: T0, rev: 9, prUrls: ["https://example.com/o/r/pull/1"] }]);
    const files = threadStorePaths(d);
    writeFileSync(files.settled, JSON.stringify({ version: 1, sequence: 5, threads: { [FULL]: { threadId: FULL, bot: BOT_ID, backend: "t3", title: null, createdAt: T1, rev: 5, settledAt: T1, prUrls: ["https://example.com/o/r/pull/2"] } } }));
    mergeTwinThreads({ dir: d });
    const [rec] = listThreads({}, { dir: d });
    assert.deepEqual(rec.prUrls, ["https://example.com/o/r/pull/1", "https://example.com/o/r/pull/2"]);
    assert.equal(rec.state, "active");
    assert.equal(rec.settledAt, undefined);
  });

  it("pairs it can't tell apart are left as they are: another bot's, or more than two forms", () => {
    const d = dir();
    seedStore(d, [
      { threadId: BARE, bot: BOT_ID, createdAt: T0, rev: 1 },
      { threadId: FULL, bot: OTHER_BOT_ID, createdAt: T0, rev: 2 },
      { threadId: OTHER_THREAD_UUID, bot: BOT_ID, createdAt: T0, rev: 3 },
      { threadId: threadKey("p1", OTHER_THREAD_UUID), bot: BOT_ID, createdAt: T0, rev: 4 },
      { threadId: threadKey("p2", OTHER_THREAD_UUID), bot: BOT_ID, createdAt: T0, rev: 5 },
    ]);
    assert.equal(mergeTwinThreads({ dir: d }), null);
    assert.equal(listThreads({}, { dir: d }).length, 5);
  });

  it("a store with no pair is not written; the first command of this version merges one (the CLI)", async () => {
    const d = dir();
    upsertThread({ bot: BOT_ID, threadId: BARE, backend: "t3", createdAt: T0 }, { dir: d });
    assert.equal(ensureThreadStore({ dir: d }), null);
    assert.deepEqual(storeSummary({ dir: d }).migrations, []);

    const home = mkdtempSync(path.join(tmpdir(), "gd-idforms-cli-"));
    const data = path.join(home, ".grokbot-dispatcher");
    seedStore(data, [
      { threadId: BARE, bot: BOT_ID, createdAt: T0, rev: 1, title: "one" },
      { threadId: FULL, bot: BOT_ID, createdAt: T1, rev: 2, title: "one" },
    ]);
    const check = await runCli(["store", "--check"], cliEnv(home));
    assert.equal(check.json?.ok, true, check.stdout);
    assert.equal(check.json.total, 1);
    const took = await runCli(["takeover", "--bot", BOT_ID, "--thread", FULL], cliEnv(home));
    assert.equal(took.json.threadId, BARE);
  });
});
