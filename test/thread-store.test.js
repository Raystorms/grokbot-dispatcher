import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  botThreads,
  getThread,
  listThreads,
  patchThread,
  settledSection,
  settleThreads,
  storeSummary,
  markReopened,
  trackedThreads,
  unsettleThreads,
  upsertThread,
} from "../lib/state/thread-store.js";
import { CODEX_SETTLED_ARCHIVE_MIGRATION, ensureThreadStore, migrateLegacyThreads } from "../lib/state/thread-store-migrate.js";
import { threadStorePaths } from "../lib/paths.js";
import { noteThreadLinks, settledWriter } from "../lib/watcher/lane.js";
import { run as runStore } from "../lib/cli/commands/store.js";
import { createSetupServer } from "../lib/setup-ui/server.js";
import { createSetupActions } from "../lib/setup-ui/actions.js";
import { cookiesFrom, fakeClock, runCli } from "./setup-ui-helpers.js";
import { cliEnv, withHome } from "./cli-env.js";
import { BOT_ID, CLAUDE_SESSION_UUID, OTHER_BOT_ID, OTHER_THREAD_ID, THREAD_ID, THREAD_UUID, codexUuid } from "./fixtures.js";

const LIB = (name) => pathToFileURL(path.join(import.meta.dirname, "..", "lib", name)).href;
const T0 = "2026-10-20T08:00:00.000Z";
const T1 = "2026-10-21T08:00:00.000Z";
const T2 = "2026-10-22T08:00:00.000Z";
const CLAUDE_THREAD = `claude-${CLAUDE_SESSION_UUID}`;
const CODEX_THREAD = `codex-${codexUuid(1)}`;

const newDir = () => mkdtempSync(path.join(tmpdir(), "gd-thread-store-"));

/** A store with three threads on three backends, for the list and search tests. */
function seeded() {
  const dir = newDir();
  const deps = { dir };
  upsertThread({ bot: BOT_ID, threadId: THREAD_ID, backend: "t3", title: "CoreBot · Fix the login flow", branch: "corebot/login", projectTitle: "ExampleApp", worktreePath: "/Users/me/dev/app-wt-CoreBot-1", createdAt: T0 }, deps);
  upsertThread({ bot: BOT_ID, threadId: CLAUDE_THREAD, backend: "claude", title: "CoreBot · Review the parser", sessionId: CLAUDE_SESSION_UUID, branch: "corebot/parser", createdAt: T1 }, deps);
  upsertThread({ bot: OTHER_BOT_ID, threadId: CODEX_THREAD, backend: "codex", title: "KitBot · Logging cleanup", prUrls: ["https://github.com/owner/repo/pull/17"], createdAt: T2 }, deps);
  return deps;
}

function runNode(code, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", code, ...args], { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", (d) => (err += d));
    child.on("exit", (c) => (c === 0 ? resolve() : reject(new Error(`writer exited ${c}: ${err}`))));
  });
}

describe("thread store: records", () => {
  it("adds a thread Active, sets the fields given on a later upsert, and keeps its creation time, bot and backend", () => {
    const deps = { dir: newDir() };
    const added = upsertThread({ bot: BOT_ID, threadId: THREAD_ID, title: "CoreBot · one", worktreePath: "/Users/me/dev/app-wt-CoreBot-1", createdAt: T0 }, deps);
    assert.equal(added.state, "active");
    assert.equal(added.backend, "t3", "a record naming no backend is the default backend's");
    const again = upsertThread({ bot: OTHER_BOT_ID, threadId: THREAD_ID, backend: "codex", title: "CoreBot · one, resumed", branch: "corebot/x", createdAt: T2 }, deps);
    assert.deepEqual(
      [again.bot, again.backend, again.title, again.branch, again.createdAt, again.worktreePath],
      [BOT_ID, "t3", "CoreBot · one, resumed", "corebot/x", T0, path.normalize("/Users/me/dev/app-wt-CoreBot-1")],
    );
    assert.deepEqual(getThread(THREAD_ID, deps), again);
    assert.equal(getThread("nope", deps), null);
    assert.ok(!Object.hasOwn(again, "rev"), "the store's own sequence stays inside");
    assert.throws(() => upsertThread({ threadId: "th_1" }, deps), /bot/);
    assert.throws(() => upsertThread({ bot: BOT_ID }, deps), /threadId/);
  });

  it("keeps a thread's own 5-hour and weekly pause thresholds (null = off) and hands both to the watcher", () => {
    const deps = { dir: newDir() };
    upsertThread({ bot: BOT_ID, threadId: THREAD_ID, title: "CoreBot · one", pauseAt: 15, pauseAtWeekly: null, createdAt: T0 }, deps);
    const rec = getThread(THREAD_ID, deps);
    assert.deepEqual([rec.pauseAt, rec.pauseAtWeekly], [15, null]);
    const tracked = trackedThreads(deps).find((t) => t.threadId === THREAD_ID);
    assert.deepEqual([tracked.pauseAt, tracked.pauseAtWeekly], [15, null]);
    upsertThread({ bot: BOT_ID, threadId: OTHER_THREAD_ID, title: "CoreBot · two", pauseAt: 10, createdAt: T0 }, deps);
    assert.equal(Object.hasOwn(trackedThreads(deps).find((t) => t.threadId === OTHER_THREAD_ID), "pauseAtWeekly"), false, "one launched before the split has none");
  });

  it("patchThread sets fields of a stored thread only, and writes nothing when they already are so", () => {
    const deps = seeded();
    const before = readFileSync(threadStorePaths(deps.dir).active, "utf8");
    assert.equal(patchThread(THREAD_ID, { title: "CoreBot · Fix the login flow" }, deps).title, "CoreBot · Fix the login flow");
    assert.equal(readFileSync(threadStorePaths(deps.dir).active, "utf8"), before, "unchanged: not rewritten");
    assert.equal(patchThread("th_unknown", { title: "x" }, deps), null);
    assert.equal(patchThread(THREAD_ID, { title: "CoreBot · Renamed" }, deps).title, "CoreBot · Renamed");
    assert.equal(getThread(THREAD_ID, deps).title, "CoreBot · Renamed");
  });
});

describe("thread store: list and search", () => {
  it("lists by bot (any case), backend, state and branch, oldest first or newest first, with a limit", () => {
    const deps = seeded();
    assert.deepEqual(botThreads(BOT_ID.toUpperCase(), deps).map((r) => r.threadId), [THREAD_ID, CLAUDE_THREAD]);
    assert.deepEqual(listThreads({ backend: "codex" }, deps).map((r) => r.threadId), [CODEX_THREAD]);
    assert.deepEqual(listThreads({ branch: "COREBOT/parser" }, deps).map((r) => r.threadId), [CLAUDE_THREAD]);
    assert.deepEqual(listThreads({ newestFirst: true, limit: 2 }, deps).map((r) => r.threadId), [CODEX_THREAD, CLAUDE_THREAD]);
    assert.deepEqual(listThreads({ bot: BOT_ID, backend: "codex" }, deps), []);
    settleThreads([{ threadId: CLAUDE_THREAD }], deps);
    assert.deepEqual(listThreads({ state: "active" }, deps).map((r) => r.threadId), [THREAD_ID, CODEX_THREAD]);
    assert.deepEqual(listThreads({ state: "settled" }, deps).map((r) => r.threadId), [CLAUDE_THREAD]);
    assert.equal(listThreads({ state: "all" }, deps).length, 3);
  });

  it("finds a thread by the start of its id or of its own UUID, a PR link or number, title words and free text", () => {
    const deps = seeded();
    upsertThread({ bot: BOT_ID, threadId: OTHER_THREAD_ID, title: "CoreBot · Other", createdAt: T2 }, deps);
    // T3's ids: the whole id, or the thread's own UUID; two that share a start are both found.
    assert.deepEqual(listThreads({ idPrefix: THREAD_UUID.slice(0, 8) }, deps).map((r) => r.threadId), [THREAD_ID]);
    assert.deepEqual(listThreads({ idPrefix: "F00D" }, deps).map((r) => r.threadId), [THREAD_ID, OTHER_THREAD_ID]);
    assert.deepEqual(listThreads({ idPrefix: "thread:project:" }, deps).length, 2);
    assert.deepEqual(listThreads({ idPrefix: "claude-5e55" }, deps).map((r) => r.threadId), [CLAUDE_THREAD]);
    for (const pr of ["https://github.com/owner/repo/pull/17", "17", "#17"]) {
      assert.deepEqual(listThreads({ pr }, deps).map((r) => r.threadId), [CODEX_THREAD], pr);
    }
    assert.deepEqual(listThreads({ pr: "18" }, deps), []);
    assert.deepEqual(listThreads({ title: "log" }, deps).map((r) => r.threadId), [THREAD_ID, CODEX_THREAD], "words that start with it");
    assert.deepEqual(listThreads({ title: "login flow" }, deps).map((r) => r.threadId), [THREAD_ID]);
    // Free text: every word somewhere in the id, title, bot, backend, branch, project, worktree, session or a PR.
    assert.deepEqual(listThreads({ text: "parser claude" }, deps).map((r) => r.threadId), [CLAUDE_THREAD]);
    assert.deepEqual(listThreads({ text: "exampleapp" }, deps).map((r) => r.threadId), [THREAD_ID]);
    assert.deepEqual(listThreads({ text: "repo/pull/17" }, deps).map((r) => r.threadId), [CODEX_THREAD]);
    assert.deepEqual(listThreads({ state: "settled", text: "app-wt-corebot" }, deps), []);
    assert.deepEqual(listThreads({ text: "nothing-like-this" }, deps), []);
  });

  it("sees another process's change at once (the cached parse and index follow the files)", async () => {
    const deps = seeded();
    assert.equal(listThreads({}, deps).length, 3);
    assert.deepEqual(listThreads({ text: "late" }, deps), []);
    await runNode(
      `const { upsertThread, settleThreads } = await import(${JSON.stringify(LIB("state/thread-store.js"))});
       upsertThread({ bot: "KitBot", threadId: "th_late", title: "late arrival" }, { dir: process.argv[1] });
       settleThreads([{ threadId: process.argv[2] }], { dir: process.argv[1] });`,
      [deps.dir, CODEX_THREAD],
    );
    assert.deepEqual(listThreads({ text: "late" }, deps).map((r) => r.threadId), ["th_late"]);
    assert.equal(getThread(CODEX_THREAD, deps).state, "settled");
  });
});

describe("thread store: Active and Settled", () => {
  it("settle moves a thread to Settled with the watcher's last wake, unsettle brings it back without it", () => {
    const deps = seeded();
    const wakeRecord = { bot: BOT_ID, key: "completed:run_1", status: "completed", at: T1, outcome: "notified" };
    assert.equal(settleThreads([{ threadId: THREAD_ID, settledAt: T2, wakeRecord }, { threadId: "th_unknown" }], deps), 1);
    const settled = getThread(THREAD_ID, deps);
    assert.equal(settled.state, "settled");
    assert.equal(settled.settledAt, T2);
    assert.ok(!Object.hasOwn(settled, "wakeRecord"), "readers don't get the watcher's record");
    assert.deepEqual(settledSection("t3", deps), { threads: { [THREAD_ID]: { bot: BOT_ID, settledAt: T2, record: wakeRecord } } });
    assert.deepEqual(settledSection("claude", deps), { threads: {} });
    // Settled again with a newer record: updated in place; the same again changes nothing.
    assert.equal(settleThreads([{ threadId: THREAD_ID, settledAt: T2, wakeRecord: { ...wakeRecord, key: "completed:run_2" } }], deps), 1);
    assert.equal(settleThreads([{ threadId: THREAD_ID, settledAt: T2, wakeRecord: { ...wakeRecord, key: "completed:run_2" } }], deps), 0);
    assert.deepEqual(trackedThreads(deps).find((t) => t.threadId === THREAD_ID), { bot: BOT_ID, threadId: THREAD_ID, backend: "t3", settled: true, settledAt: T2 });

    assert.equal(unsettleThreads([THREAD_ID, CLAUDE_THREAD], deps), 1, "only a Settled thread moves back");
    const back = getThread(THREAD_ID, deps);
    assert.equal(back.state, "active");
    assert.equal(back.settledAt, undefined);
    assert.deepEqual(settledSection("t3", deps), { threads: {} });
    // Nothing is ever dropped: the files hold each thread exactly once.
    const files = threadStorePaths(deps.dir);
    // Read directly: what is checked is that no thread is in both files or in neither.
    const ids = [files.active, files.settled].flatMap((f) => (existsSync(f) ? Object.keys(JSON.parse(readFileSync(f, "utf8")).threads) : []));
    assert.deepEqual(ids.sort(), [THREAD_ID, CLAUDE_THREAD, CODEX_THREAD].sort());
  });

  it("markReopened stamps a thread, Active or Settled; the watcher sees when, a settle keeps it, moving back drops it", () => {
    let now = Date.parse(T1);
    const deps = { ...seeded(), now: () => now };
    const reopenedAt = () => trackedThreads(deps).find((t) => t.threadId === THREAD_ID).reopenedAt;
    assert.equal(markReopened(THREAD_ID, deps), 1, "an Active one too (a send racing the watcher's move)");
    assert.equal(reopenedAt(), T1);
    settleThreads([{ threadId: THREAD_ID, settledAt: T2 }], deps);
    assert.equal(reopenedAt(), T1, "kept when it settles: the watcher compares it with the settle time");
    now = Date.parse(T2) + 1000;
    assert.equal(markReopened([THREAD_ID, "th_unknown"], deps), 1);
    assert.equal(getThread(THREAD_ID, deps).state, "settled", "still settled until the watcher moves it");
    assert.equal(reopenedAt(), new Date(now).toISOString());
    unsettleThreads([THREAD_ID], deps);
    assert.equal(getThread(THREAD_ID, deps).reopenedAt, undefined);
  });

  it("counts per backend and per bot, each state", () => {
    const deps = seeded();
    settleThreads([{ threadId: CLAUDE_THREAD }], deps);
    const s = storeSummary(deps);
    assert.deepEqual([s.total, s.active, s.settled], [3, 2, 1]);
    assert.deepEqual(s.byBackend, { t3: { active: 1, settled: 0 }, claude: { active: 0, settled: 1 }, codex: { active: 1, settled: 0 } });
    assert.deepEqual(s.byBot[BOT_ID], { active: 1, settled: 1, byBackend: { t3: { active: 1, settled: 0 }, claude: { active: 0, settled: 1 } } });
    assert.deepEqual(s.byBot[OTHER_BOT_ID], { active: 1, settled: 0, byBackend: { codex: { active: 1, settled: 0 } } });
  });

  it("a move cut short by a crash (the thread in both files) reads as the newer copy and is mended by the next change", () => {
    const deps = seeded();
    const files = threadStorePaths(deps.dir);
    // Written by hand: the state a crash between a settle's two writes leaves (the Settled copy written, the Active one
    // not yet dropped), which no API call can produce.
    const active = JSON.parse(readFileSync(files.active, "utf8"));
    const copy = { ...active.threads[THREAD_ID], rev: active.sequence + 1, settledAt: T2 };
    writeFileSync(files.settled, JSON.stringify({ version: 1, sequence: active.sequence + 1, threads: { [THREAD_ID]: copy } }));
    assert.equal(getThread(THREAD_ID, deps).state, "settled");
    assert.equal(listThreads({}, deps).length, 3, "listed once");
    assert.equal(storeSummary(deps).settled, 1);
    upsertThread({ bot: BOT_ID, threadId: "th_new" }, deps);
    assert.ok(!Object.hasOwn(JSON.parse(readFileSync(files.active, "utf8")).threads, THREAD_ID), "the stale Active copy is gone");
    assert.equal(getThread(THREAD_ID, deps).state, "settled");
  });

  it("a damaged store file is never written over: a change fails and the file stays as it was", () => {
    const deps = seeded();
    const files = threadStorePaths(deps.dir);
    writeFileSync(files.settled, "{oops");
    assert.throws(() => settleThreads([{ threadId: THREAD_ID }], deps), /not valid JSON/);
    assert.equal(readFileSync(files.settled, "utf8"), "{oops");
    assert.equal(getThread(THREAD_ID, deps).state, "active");
  });
});

describe("thread store: review fixes (Codex review)", () => {
  it("a record a hand edit broke is hidden from readers but written back as it was by every change", () => {
    const deps = seeded();
    const files = threadStorePaths(deps.dir);
    // Written by hand: a damaged record no API call can make.
    const data = JSON.parse(readFileSync(files.active, "utf8"));
    data.threads.th_broken = { threadId: "th_broken", bot: 7, title: "kept anyway" };
    writeFileSync(files.active, JSON.stringify(data));
    assert.equal(getThread("th_broken", deps), null);
    upsertThread({ bot: BOT_ID, threadId: "th_new" }, deps);
    settleThreads([{ threadId: THREAD_ID }], deps);
    // Read directly: the point is that the file still holds the damaged entry.
    assert.deepEqual(JSON.parse(readFileSync(files.active, "utf8")).threads.th_broken, { threadId: "th_broken", bot: 7, title: "kept anyway" });
  });

  it("a Settled section entry newer than the store's Active record settles it, even with no log left", () => {
    const dir = newDir();
    const deps = { dir, now: () => Date.parse(T0) };
    upsertThread({ bot: BOT_ID, threadId: "th_1", title: "one" }, deps);
    // As a run cut short after removing the logs: only the section is left, settled after the store's record.
    const record = { bot: BOT_ID, key: "completed:r1", status: "completed", at: T1 };
    writeFileSync(path.join(dir, "settled.json"), JSON.stringify({ version: 1, threads: { th_1: { bot: BOT_ID, settledAt: T1, record } } }));
    migrateLegacyThreads(deps);
    assert.equal(getThread("th_1", deps).state, "settled");
    assert.deepEqual(settledSection("t3", deps).threads.th_1.record, record);
    assert.ok(!existsSync(path.join(dir, "settled.json")));
  });

  it("CLI sessions are moved in when only the registry has them, once", () => {
    const dir = newDir();
    writeFileSync(path.join(dir, "cli-sessions.json"), JSON.stringify({ sessions: { [CLAUDE_THREAD]: { threadId: CLAUDE_THREAD, bot: BOT_ID, backend: "claude", sessionId: CLAUDE_SESSION_UUID, name: "CoreBot · Review", state: "idle", startedAt: T1 } } }));
    const result = migrateLegacyThreads({ dir });
    assert.deepEqual([result.added, result.backup], [1, null]);
    assert.deepEqual(listThreads({}, { dir }).map((r) => [r.threadId, r.bot, r.backend, r.state]), [[CLAUDE_THREAD, BOT_ID, "claude", "active"]]);
    assert.equal(migrateLegacyThreads({ dir }), null, "the store exists now: nothing more");
  });

  it("a separate watcher's Settled section (GROKBOT_DISPATCHER_WATCH_DIR) is moved aside without settling anything", async () => {
    const home = newDir();
    const data = path.join(home, ".grokbot-dispatcher");
    const own = path.join(home, "own-watch");
    mkdirSync(data, { recursive: true });
    mkdirSync(own);
    writeFileSync(path.join(data, `${BOT_ID}.threads.json`), JSON.stringify({ threads: [{ threadId: "th_1", createdAt: T0 }] }));
    writeFileSync(path.join(own, "settled.json"), JSON.stringify({ version: 1, threads: { th_1: { bot: BOT_ID, settledAt: T1, record: { key: "k" } } } }));
    await withHome(home, () => {
      process.env.GROKBOT_DISPATCHER_WATCH_DIR = own;
      const result = ensureThreadStore();
      assert.equal(result.sources, 2);
      assert.equal(getThread("th_1").state, "active");
      assert.deepEqual(settledSection("t3").threads, {});
      assert.ok(!existsSync(path.join(own, "settled.json")), "backed up and moved out of the way");
    });
  });
});

describe("thread store: review fixes, round 2 (Codex review)", () => {
  it("after a failed write the lane's writer compares with the store itself, so a move that landed in part is undone", () => {
    const deps = seeded();
    const files = threadStorePaths(deps.dir);
    const section = settledSection("t3", deps);
    const write = settledWriter(section, { backend: "t3", store: deps });
    // The write fails (a damaged file, written by hand: the store refuses to write over it)...
    const good = readFileSync(files.active, "utf8");
    writeFileSync(files.active, "{oops");
    section.threads[THREAD_ID] = { bot: BOT_ID, settledAt: T2, record: { key: "completed:r1" } };
    assert.equal(write(), false);
    // ...and the core keeps the thread Active. As if the write had landed in part: the Settled copy is in its file.
    delete section.threads[THREAD_ID];
    writeFileSync(files.active, good);
    settleThreads([{ threadId: THREAD_ID, settledAt: T2 }], deps);
    assert.equal(getThread(THREAD_ID, deps).state, "settled");
    assert.equal(write(), true);
    assert.equal(getThread(THREAD_ID, deps).state, "active", "brought back in line with the watcher");
  });

  it("old files with the same name, in folders of the same name, are each kept in the backup", async () => {
    const home = newDir();
    const data = path.join(home, ".grokbot-dispatcher");
    // A separate watcher's folder that happens to be named like the dry run's.
    const own = path.join(home, "elsewhere", "watch-dry-run");
    mkdirSync(path.join(data, "watch-dry-run"), { recursive: true });
    mkdirSync(own, { recursive: true });
    const texts = {
      [path.join(data, "settled.json")]: JSON.stringify({ version: 1, threads: { real: { bot: BOT_ID, settledAt: T1 } } }),
      [path.join(data, "watch-dry-run", "settled.json")]: JSON.stringify({ version: 1, threads: { dry: { bot: BOT_ID, settledAt: T1 } } }),
      [path.join(own, "settled.json")]: JSON.stringify({ version: 1, threads: { own: { bot: BOT_ID, settledAt: T1 } } }),
    };
    for (const [f, text] of Object.entries(texts)) writeFileSync(f, text);
    await withHome(home, () => {
      process.env.GROKBOT_DISPATCHER_WATCH_DIR = own;
      const result = ensureThreadStore();
      assert.equal(result.sources, 3);
      const kept = readdirSync(result.backup).map((f) => readFileSync(path.join(result.backup, f), "utf8")).sort();
      assert.deepEqual(kept, Object.values(texts).sort(), "every old file's copy, none written over");
      for (const f of Object.keys(texts)) assert.ok(!existsSync(f));
    });
  });
});

describe("thread store: review fixes, round 3 (Codex review)", () => {
  it("a store file that is valid JSON but not shaped as one is never written over", () => {
    for (const text of ['{"version":1,"threads":[{"threadId":"th_1","bot":"CoreBot","backend":"t3"}]}', '[{"threadId":"th_1"}]', '"text"']) {
      const deps = { dir: newDir() };
      const files = threadStorePaths(deps.dir);
      // Written by hand: a file no API call can make.
      writeFileSync(files.active, text);
      assert.throws(() => upsertThread({ bot: BOT_ID, threadId: "th_2" }, deps), /not a thread store file/, text);
      assert.equal(readFileSync(files.active, "utf8"), text, text);
    }
  });

  it("a PR link finds only that PR; a number finds every PR with it", () => {
    const deps = seeded();
    upsertThread({ bot: BOT_ID, threadId: "th_other_repo", prUrls: ["https://github.com/owner/other/pull/17"] }, deps);
    assert.deepEqual(listThreads({ pr: "https://github.com/owner/repo/pull/17" }, deps).map((r) => r.threadId), [CODEX_THREAD]);
    assert.deepEqual(listThreads({ pr: "https://github.com/owner/third/pull/17" }, deps), []);
    assert.deepEqual(listThreads({ pr: "17" }, deps).map((r) => r.threadId).sort(), [CODEX_THREAD, "th_other_repo"].sort());
  });
});

describe("thread store: concurrent writers", () => {
  it("processes adding, settling and unsettling at once lose no update", { timeout: 60_000 }, async () => {
    const deps = { dir: newDir() };
    const WRITERS = 8;
    const PER = 6;
    // Each writer adds its threads, settles every one, then brings the even ones back: the end state is known.
    const code = `
      const s = await import(${JSON.stringify(LIB("state/thread-store.js"))});
      const [dir, w, per] = [process.argv[1], Number(process.argv[2]), Number(process.argv[3])];
      const id = (i) => "th-" + w + "-" + i;
      for (let i = 0; i < per; i++) s.upsertThread({ bot: "Bot" + (w % 3), threadId: id(i), title: "t " + i, backend: i % 2 ? "codex" : "t3" }, { dir });
      for (let i = 0; i < per; i++) s.settleThreads([{ threadId: id(i), wakeRecord: { key: "k" + i } }], { dir });
      for (let i = 0; i < per; i += 2) s.unsettleThreads([id(i)], { dir });
      for (let i = 0; i < per; i++) s.patchThread(id(i), { branch: "b-" + w + "-" + i }, { dir });`;
    await Promise.all(Array.from({ length: WRITERS }, (_, w) => runNode(code, [deps.dir, String(w), String(PER)])));
    const all = listThreads({}, deps);
    assert.equal(all.length, WRITERS * PER, "every thread kept, each once");
    for (const r of all) {
      const i = Number(r.threadId.split("-")[2]);
      assert.equal(r.state, i % 2 ? "settled" : "active", r.threadId);
      assert.equal(r.branch, `b-${r.threadId.slice(3)}`, r.threadId);
    }
    assert.equal(Object.keys(settledSection("codex", deps).threads).length, WRITERS * (PER / 2));
    assert.deepEqual(readdirSync(deps.dir).filter((n) => /\.(lock|tmp)$/.test(n)), [], "no lock or temp files left");
  });
});

describe("thread store: migration from the older files", () => {
  /**
   * A data folder as the version before the thread store left it: two bots' thread logs (one still under a name, with
   * a record from before records named their backend), the watcher's Settled sections for T3 and codex (one entry for a
   * thread no log names), a dry run's section, a damaged log, and the CLI sessions registry with a session no log has.
   */
  function legacyData() {
    const dir = newDir();
    mkdirSync(path.join(dir, "watch-dry-run"));
    const w = (file, data) => writeFileSync(path.join(dir, file), typeof data === "string" ? data : JSON.stringify(data, null, 2));
    w(`${BOT_ID}.threads.json`, {
      threads: [
        { threadId: THREAD_ID, projectId: "p", projectTitle: "ExampleApp", instanceId: "codex", model: "m1", workspace: "worktree", worktreePath: "/Users/me/dev/app-wt-CoreBot-1", branch: "corebot/login", title: "CoreBot · Fix login", createdAt: T0, pauseAt: 10 },
        { threadId: OTHER_THREAD_ID, backend: "t3", projectId: "p", title: "CoreBot · Open", createdAt: T1 },
        { threadId: CLAUDE_THREAD, backend: "claude", title: "CoreBot · Review", worktreePath: "/Users/me/dev/app-wt-CoreBot-2", createdAt: T1 },
      ],
    });
    w("kitbot.threads.json", {
      threads: [
        { threadId: "th_kit", projectId: "p", title: "KitBot · Old", createdAt: T0 },
        // Also in the first log (by file name): that one's, as the watcher read them; this only fills in a field.
        { threadId: THREAD_ID, title: "duplicate", createdAt: T2, instanceId: "codex" },
      ],
    });
    w("GuideBot.threads.json", "{damaged");
    w("settled.json", {
      version: 1,
      threads: {
        [THREAD_ID]: { bot: BOT_ID, settledAt: T2, record: { bot: BOT_ID, key: "completed:run_3", status: "completed", at: T1, outcome: "notified", sentAt: T1 } },
        th_kit: { bot: "kitbot", settledAt: T1 },
        th_orphan: { bot: "kitbot", settledAt: T1, record: { bot: "kitbot", key: "completed:r", status: "completed", at: T0 } },
      },
    });
    w("settled.codex.json", { version: 1, threads: {} });
    w(path.join("watch-dry-run", "settled.json"), { version: 1, threads: { [OTHER_THREAD_ID]: { bot: BOT_ID, settledAt: T2 } } });
    w("cli-sessions.json", {
      sequence: 3,
      sessions: {
        [CLAUDE_THREAD]: { threadId: CLAUDE_THREAD, bot: BOT_ID, backend: "claude", sessionId: CLAUDE_SESSION_UUID, name: "CoreBot · Review", state: "idle", startedAt: T1, stateAt: T1 },
        [CODEX_THREAD]: { threadId: CODEX_THREAD, bot: OTHER_BOT_ID, backend: "codex", sessionId: codexUuid(1), name: "KitBot · Codex work", worktree: "/Users/me/dev/app-wt-KitBot-1", branch: "kitbot/work", state: "stopped", startedAt: T2, stateAt: T2, archivedAt: T2 },
      },
    });
    return dir;
  }

  const legacyNames = (dir) => [...readdirSync(dir), ...readdirSync(path.join(dir, "watch-dry-run")).map((f) => `watch-dry-run/${f}`)].filter((f) => /threads\.json$|(^|\/)settled(\.[a-z]+)?\.json$/.test(f) && !f.startsWith("threads."));

  it("moves every thread and session in with its state, keeps a byte-for-byte backup, and removes the old files", () => {
    const dir = legacyData();
    const originals = Object.fromEntries(legacyNames(dir).map((f) => [f, readFileSync(path.join(dir, f), "utf8")]));
    const deps = { dir };
    const result = ensureThreadStore(deps);
    assert.equal(result.sources, 6);
    assert.deepEqual([result.added, result.active, result.settled, result.unreadable], [6, 3, 3, 1]);

    const byId = Object.fromEntries(listThreads({}, deps).map((r) => [r.threadId, r]));
    assert.deepEqual(Object.keys(byId).sort(), [THREAD_ID, OTHER_THREAD_ID, CLAUDE_THREAD, CODEX_THREAD, "th_kit", "th_orphan"].sort());
    // A logged thread the watcher had settled: Settled, every field kept, its last wake with it.
    const first = byId[THREAD_ID];
    assert.deepEqual(
      [first.state, first.bot, first.backend, first.title, first.projectTitle, first.model, first.instanceId, first.branch, first.pauseAt, first.createdAt, first.settledAt],
      ["settled", BOT_ID, "t3", "CoreBot · Fix login", "ExampleApp", "m1", "codex", "corebot/login", 10, T0, T2],
    );
    assert.equal(settledSection("t3", deps).threads[THREAD_ID].record.key, "completed:run_3");
    // The dry run's section says nothing about the real state.
    assert.equal(byId[OTHER_THREAD_ID].state, "active");
    // A bot still under its name keeps it (bot migrate moves it to its ID).
    assert.deepEqual([byId.th_kit.bot, byId.th_kit.state], ["kitbot", "settled"]);
    // Kept although no log names it.
    assert.deepEqual([byId.th_orphan.bot, byId.th_orphan.state], ["kitbot", "settled"]);
    // A session only the registry had: added with what the registry knows, Active until the watcher settles it.
    const codex = byId[CODEX_THREAD];
    assert.deepEqual(
      [codex.bot, codex.backend, codex.title, codex.branch, codex.sessionId, codex.createdAt, codex.state],
      [OTHER_BOT_ID, "codex", "KitBot · Codex work", "kitbot/work", codexUuid(1), T2, "active"],
    );
    assert.equal(byId[CLAUDE_THREAD].sessionId, CLAUDE_SESSION_UUID, "a logged session gets its session id from the registry");

    // The old files are gone, each one byte-for-byte in the backup (the damaged one too); the registry stays.
    assert.deepEqual(legacyNames(dir), []);
    assert.ok(existsSync(path.join(dir, "cli-sessions.json")));
    for (const [f, text] of Object.entries(originals)) {
      const name = f.startsWith("watch-dry-run/") ? `watch-dry-run-${path.basename(f)}` : f;
      assert.equal(readFileSync(path.join(result.backup, name), "utf8"), text, f);
    }
    // The legacy move, then the codex one, which had no settled codex session to archive (nothing backed up).
    const [moved, codexArchive] = storeSummary(deps).migrations;
    assert.deepEqual(moved, result);
    assert.deepEqual([codexArchive.name, codexArchive.backup, codexArchive.queued], [CODEX_SETTLED_ARCHIVE_MIGRATION, null, 0]);
    // Done: nothing more to move, nothing changes.
    const after = readFileSync(threadStorePaths(dir).active, "utf8");
    assert.equal(migrateLegacyThreads(deps), null);
    assert.equal(readFileSync(threadStorePaths(dir).active, "utf8"), after);
  });

  it("run again after a crash before the old files went, or on a file an older version wrote since, adds only what is new", () => {
    const dir = legacyData();
    const deps = { dir };
    const first = migrateLegacyThreads(deps);
    // The bot reused a thread since: back to Active, renamed.
    unsettleThreads([THREAD_ID], deps);
    patchThread(THREAD_ID, { title: "CoreBot · Fix login again" }, deps);
    const before = listThreads({}, deps);
    // As if the run had crashed before removing the old files: they are all back.
    for (const f of readdirSync(first.backup)) {
      const to = f.startsWith("watch-dry-run-") ? path.join(dir, "watch-dry-run", f.slice("watch-dry-run-".length)) : path.join(dir, f);
      writeFileSync(to, readFileSync(path.join(first.backup, f)));
    }
    // And an older version still running logged a new thread meanwhile.
    const log = JSON.parse(readFileSync(path.join(dir, "kitbot.threads.json"), "utf8"));
    log.threads.push({ threadId: "th_kit_2", title: "KitBot · New", createdAt: T2 });
    writeFileSync(path.join(dir, "kitbot.threads.json"), JSON.stringify(log));

    const again = migrateLegacyThreads(deps);
    assert.equal(again.added, 1);
    const now = listThreads({}, deps);
    assert.deepEqual(now.filter((r) => r.threadId !== "th_kit_2"), before, "what the store had stays as it was (no stale settle)");
    assert.deepEqual([getThread("th_kit_2", deps).bot, getThread("th_kit_2", deps).state], ["kitbot", "active"]);
    assert.deepEqual(legacyNames(dir), []);
    assert.equal(storeSummary(deps).migrations.length, 2);
  });

  it("the first command of the new version migrates, and the watcher's moves land in the store", async () => {
    const home = newDir();
    const data = path.join(home, ".grokbot-dispatcher");
    mkdirSync(data, { recursive: true });
    writeFileSync(path.join(data, `${BOT_ID}.threads.json`), JSON.stringify({ threads: [{ threadId: "th_1", title: "CoreBot · one", createdAt: T0 }, { threadId: "th_2", title: "CoreBot · two", createdAt: T1 }] }));
    writeFileSync(path.join(data, "settled.json"), JSON.stringify({ version: 1, threads: { th_2: { bot: BOT_ID, settledAt: T1 } } }));
    // Reading the store moves nothing: only a command or the watcher's start does.
    await withHome(home, () => {
      assert.deepEqual(listThreads(), []);
      assert.deepEqual(storeSummary().byBackend, {});
      assert.ok(existsSync(path.join(data, `${BOT_ID}.threads.json`)));
    });
    const cli = async (args) => JSON.parse((await runCli(args, cliEnv(home))).stdout);
    const check = await cli(["store", "--check"]);
    assert.deepEqual([check.ok, check.total, check.active, check.settled], [true, 2, 1, 1]);
    assert.deepEqual(check.byBot[BOT_ID], { active: 1, settled: 1, byBackend: { t3: { active: 1, settled: 1 } }, botName: null });
    assert.equal(check.migrations.length, 1);
    assert.ok(!existsSync(path.join(data, `${BOT_ID}.threads.json`)));
    const found = await cli(["store", "--search", "two"]);
    assert.deepEqual(found.threads.map((t) => [t.threadId, t.state]), [["th_2", "settled"]]);
    // --search with no text, only a filter (here --pr): every thread that filter finds.
    await withHome(home, () => upsertThread({ bot: BOT_ID, threadId: "th_1", prUrls: ["https://github.com/example/app/pull/7"] }));
    const byPr = await cli(["store", "--search", "--pr", "7"]);
    assert.equal(byPr.ok, true, JSON.stringify(byPr));
    assert.deepEqual(byPr.threads.map((t) => t.threadId), ["th_1"]);
    await withHome(home, async () => {
      await assert.rejects(runStore({ values: { state: "gone" }, flags: {} }), /--state/);
      await assert.rejects(runStore({ values: { search: "x", limit: "0" }, flags: {} }), /--limit/);

      // The lane's writer: a thread the core moves in or out of its section in memory goes to the store.
      const section = settledSection("t3");
      const writes = { owns: true };
      const write = settledWriter(section, { backend: "t3", ownsState: () => writes.owns });
      section.threads.th_1 = { bot: BOT_ID, settledAt: T2, record: { bot: BOT_ID, key: "completed:r1" } };
      delete section.threads.th_2;
      assert.equal(write(), true);
      assert.deepEqual(listThreads({ state: "settled" }).map((r) => r.threadId), ["th_1"]);
      assert.deepEqual(listThreads({ state: "active" }).map((r) => r.threadId), ["th_2"]);
      // A successor owns the files: nothing is written, and the core keeps the thread where it was.
      writes.owns = false;
      delete section.threads.th_1;
      assert.equal(write(), false);
      assert.equal(getThread("th_1").state, "settled");
      // A dry run keeps its moves in memory.
      const dry = settledWriter(settledSection("t3"), { backend: "t3", writesStore: false });
      assert.equal(dry(), true);
      assert.equal(getThread("th_1").state, "settled");

      // A wake's PR links and branch go onto the thread's record (added to those it has), so they can be searched.
      noteThreadLinks({ threadId: "th_2", result: { prUrls: ["https://github.com/owner/repo/pull/5"], branch: "corebot/two" } });
      noteThreadLinks({ threadId: "th_2", result: { prUrls: ["https://github.com/owner/repo/pull/6"] } });
      assert.deepEqual(getThread("th_2").prUrls, ["https://github.com/owner/repo/pull/5", "https://github.com/owner/repo/pull/6"]);
      assert.deepEqual(listThreads({ pr: "5" }).map((r) => r.threadId), ["th_2"]);
      assert.deepEqual(listThreads({ branch: "corebot/two" }).map((r) => r.threadId), ["th_2"]);
    });
  });
});

describe("thread store: the setup page's list", () => {
  it("GET /api/threads lists Active or Settled threads with a search, a bot's page only that bot's, and needs a session", async () => {
    const deps = seeded();
    settleThreads([{ threadId: CLAUDE_THREAD }], deps);
    const clock = fakeClock();
    const start = async (bot) => {
      // No backend is asked for live state here (setup-ui-page.test.js covers that merge).
      const actions = createSetupActions({ bot }, { configFile: path.join(deps.dir, "notify.json"), dir: deps.dir, takeoverFile: path.join(deps.dir, "takeover.json"), readLiveThreads: async () => new Map() });
      const srv = createSetupServer({ bot, mode: bot ? "setup" : "status", actions }, { now: clock.now, timers: clock.timers });
      const info = await srv.start();
      const res = await fetch(info.url, { redirect: "manual" });
      return { srv, base: `http://127.0.0.1:${info.port}`, cookie: cookiesFrom(res).join("; ") };
    };
    const status = await start(null);
    try {
      assert.equal((await fetch(`${status.base}/api/threads`)).status, 403);
      const get = async (query, s = status) => (await fetch(`${s.base}/api/threads${query}`, { headers: { Cookie: s.cookie } })).json();
      const active = await get("?state=active");
      assert.deepEqual(active.threads.map((t) => [t.threadId, t.state]), [[CODEX_THREAD, "active"], [THREAD_ID, "active"]]);
      assert.deepEqual(active.counts, { active: 2, settled: 1 });
      const found = await get("?state=settled&q=parser");
      assert.deepEqual(found.threads.map((t) => t.threadId), [CLAUDE_THREAD]);
      assert.deepEqual((await get("?pr=17")).threads.map((t) => t.threadId), [CODEX_THREAD]);
      assert.deepEqual((await get(`?id=${THREAD_UUID.slice(0, 8)}`)).threads.map((t) => t.threadId), [THREAD_ID]);
      assert.equal((await fetch(`${status.base}/api/threads?state=gone`, { headers: { Cookie: status.cookie } })).status, 400);
    } finally {
      await status.srv.close("test-end");
    }
    const page = await start(OTHER_BOT_ID);
    try {
      const mine = await (await fetch(`${page.base}/api/threads?bot=${BOT_ID}`, { headers: { Cookie: page.cookie } })).json();
      assert.deepEqual(mine.threads.map((t) => t.threadId), [CODEX_THREAD], "a bot's page lists only its threads");
    } finally {
      await page.srv.close("test-end");
    }
  });
});
