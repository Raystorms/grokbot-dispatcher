// `bot migrate` (lib/state/bot-migrate.js): the one-time move of a bot set up by name to its agent ID, safe to
// rerun, never overwriting what the ID already has, keeping a backup and never printing a webhook URL or key.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { listBots, migrateBot } from "../lib/state/bot-migrate.js";
import { botDisplayName, botWorktreeTag, readBots } from "../lib/state/bots.js";
import { findBotConfig, moveBotNotifyEntries, readNotifyConfig } from "../lib/state/notify-config.js";
import { readSentLog } from "../lib/state/sent-log.js";
import { readReadState } from "../lib/state/read-state-store.js";
import { readActiveWorktreeClaims } from "../lib/state/worktree-claims.js";
import { readWorktreeOptions } from "../lib/state/worktree-options.js";
import { readSessionRegistry } from "../lib/state/session-registry.js";
import { readTakeovers } from "../lib/state/takeover-store.js";
import { readAutoResumeOptOuts } from "../lib/state/auto-resume-store.js";
import { readNotifyState } from "../lib/state/notify-state-store.js";
import { listBotWorktrees } from "../lib/worktree/paths.js";
import { withWatcherStopped } from "../lib/watcher/supervisor.js";
import { cliEnv, withHome } from "./cli-env.js";
import { makeKey } from "./setup-ui-helpers.js";
import { BOT_ID, OTHER_BOT_ID } from "./fixtures.js";
import { botThreads, settledSection, trackedThreads } from "../lib/state/thread-store.js";
import { ensureThreadStore } from "../lib/state/thread-store-migrate.js";

const BIN = fileURLToPath(new URL("../bin/grokbot-dispatcher.mjs", import.meta.url));
const KEY = makeKey();
const URL_PATH = "/hooks/migrate-secret-path";
const NOW = new Date().toISOString();

/**
 * A data folder as a bot named CoreBot left it before agent IDs: every per-bot file and every shared one, its threads
 * in the thread logs and Settled section of the version before the thread store, already moved into the store as the
 * first command of this version does (`migrated: false`: left for the command to move).
 */
function legacyHome({ name = "CoreBot", migrated = true } = {}) {
  const home = mkdtempSync(path.join(tmpdir(), "gd-migrate-"));
  const dir = path.join(home, ".grokbot-dispatcher");
  mkdirSync(path.join(dir, "watch-dry-run"), { recursive: true });
  const w = (file, data) => writeFileSync(path.join(dir, file), JSON.stringify(data));
  w(`${name}.threads.json`, {
    threads: [
      { threadId: "th_t3", backend: "t3", title: "CoreBot · on T3", createdAt: NOW },
      { threadId: "th_claude", backend: "claude", title: "CoreBot · on claude", worktreePath: "/dev/app-wt-CoreBot-1", createdAt: NOW },
      { threadId: "codex-th", backend: "codex", title: "CoreBot · on codex", worktreePath: "/dev/app-wt-CoreBot-2", createdAt: NOW },
    ],
  });
  w(`${name}.sent.json`, { threads: { th_t3: { messages: ["m_1"], requests: {} } } });
  w(`${name}.read.json`, { threads: { th_t3: "cursor_1" }, readAt: { th_t3: NOW } });
  w(`${name}.worktrees.json`, { worktrees: { "/dev/app-wt-CoreBot-1": { skipLfs: true, updatedAt: NOW } } });
  w(`${name}.worktree-claims.json`, { claims: [{ path: "/dev/app-wt-CoreBot-2", branch: "b", claimedAt: NOW }] });
  // Matched case-insensitively, as names always were.
  w("notify.json", {
    bots: { [name.toLowerCase()]: { url: `https://hooks.example.com${URL_PATH}`, key: KEY, header: "Authorization" }, GuideBot: { url: "https://hooks.example.com/g", key: "g", header: "Authorization" } },
    wake: { [name]: { wakePolicy: "all" } },
    pauseAt: { [name]: 15 },
    userName: "Alex",
  });
  w("cli-sessions.json", {
    sessions: {
      th_claude: { threadId: "th_claude", bot: name, backend: "claude", sessionId: "s1", startedAt: NOW, state: "idle", stateAt: NOW, worktree: "/dev/app-wt-CoreBot-1" },
      "codex-th": { threadId: "codex-th", bot: name.toUpperCase(), backend: "codex", sessionId: "s2", startedAt: NOW, state: "busy", stateAt: NOW, worktree: "/dev/app-wt-CoreBot-2" },
      th_other: { threadId: "th_other", bot: "GuideBot", backend: "claude", sessionId: "s3", startedAt: NOW, state: "idle", stateAt: NOW },
    },
  });
  w("takeover.json", { threads: { th_t3: { bot: name, state: "taken-over", since: NOW, at: NOW } } });
  w("auto-resume.json", { threads: { th_t3: { off: true, bot: name, at: NOW } } });
  w("notify-state.json", {
    version: 1,
    threads: { th_t3: { bot: name, key: "completed:r1", status: "completed", at: NOW, payload: { bot: name, threadId: "th_t3" } } },
    pauses: { th_t3: { bot: name, phase: "asked" } },
    settling: { th_t3: { bot: name, key: "completed:r2", item: { bot: name, payload: { bot: name } } } },
  });
  w("notify-state.codex.json", { version: 1, threads: { "codex-th": { bot: name, key: "k", status: "completed", at: NOW } } });
  // The watcher's Settled section keeps each settled thread's bot too.
  w("settled.codex.json", { version: 1, threads: { "codex-old": { bot: name, settledAt: NOW, record: { bot: name, key: "k", status: "completed", at: NOW } } } });
  writeFileSync(path.join(dir, "watch-dry-run", "notify-state.json"), JSON.stringify({ version: 1, threads: { th_t3: { bot: name, key: "k" } } }));
  // Another bot's data is left alone.
  w("GuideBot.threads.json", { threads: [{ threadId: "th_g", backend: "t3", title: "GuideBot · x", createdAt: NOW }] });
  // Every one-time migration of the thread store done, as the first command of this version does them.
  if (migrated) ensureThreadStore({ dir });
  return { home, dir };
}

function cli(home, args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [BIN, ...args], { env: cliEnv(home), encoding: "utf8", timeout: 30_000 }, (error, stdout, stderr) => {
      resolve({ code: error ? error.code : 0, stdout, stderr, json: JSON.parse(stdout.trim().split("\n").pop()) });
    });
  });
}

/** Every file under `dir`, with its text (to check nothing changed). */
function snapshot(dir) {
  const out = {};
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[path.relative(dir, p)] = readFileSync(p, "utf8");
    }
  };
  walk(dir);
  return out;
}

describe("bot migrate", () => {
  it("moves every file, notify.json entry and shared bot field to the ID, keeps a private backup, and prints no secret", async () => {
    const { home, dir } = legacyHome({ migrated: false });
    const before = snapshot(dir);
    const r = await cli(home, ["bot", "migrate", "--name", "corebot", "--id", BOT_ID.toUpperCase()]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    for (const out of [r.stdout, r.stderr]) {
      assert.ok(!out.includes(KEY.split(" ")[1]), "the key is never printed");
      assert.ok(!out.includes(URL_PATH), "nor the webhook URL");
    }
    const out = r.json;
    assert.equal(out.bot, BOT_ID);
    assert.equal(out.name, "CoreBot", "the name as its files had it");
    assert.deepEqual(out.moved.map((m) => m.to).sort(), ["sent", "read", "worktrees", "worktree-claims"].map((k) => `${BOT_ID}.${k}.json`).sort());
    assert.deepEqual(out.notify.sort(), ["bots", "pauseAt", "wake"]);
    assert.deepEqual(Object.fromEntries(out.updated.map((u) => [u.file, u.count])), {
      "cli-sessions.json": 2,
      "takeover.json": 1,
      "auto-resume.json": 1,
      "notify-state.json": 6,
      "notify-state.codex.json": 1,
      // Its three logged threads and the settled one, which the command moved into the thread store first.
      "threads.*.json": 4,
      "watch-dry-run/notify-state.json": 1,
    });
    assert.equal(out.watcherStopped, false);

    // The backup holds the files as they were, user-only.
    const backup = out.backup;
    assert.ok(backup.startsWith(path.join(dir, "migrate-backup")));
    assert.equal(readFileSync(path.join(backup, "notify.json"), "utf8"), before["notify.json"]);
    assert.ok(readdirSync(backup).includes("threads.active.json"), "the thread store as it was before the move");
    // The thread store's own migration (the command's first step) kept the old thread files in a backup of its own.
    const storeBackup = readdirSync(path.join(dir, "migrate-backup")).find((d) => d.endsWith("-thread-store"));
    for (const f of ["CoreBot.threads.json", "GuideBot.threads.json", "settled.codex.json"]) {
      assert.equal(readFileSync(path.join(dir, "migrate-backup", storeBackup, f), "utf8"), before[f], f);
    }
    assert.equal(readFileSync(path.join(backup, "watch-dry-run-notify-state.json"), "utf8"), before[path.join("watch-dry-run", "notify-state.json")]);
    if (process.platform !== "win32") {
      assert.equal(statSync(backup).mode & 0o777, 0o700);
      for (const f of readdirSync(backup)) assert.equal(statSync(path.join(backup, f)).mode & 0o077, 0, f);
    }

    await withHome(home, () => {
      // Read back through each store: everything is the ID's now.
      assert.equal(botThreads(BOT_ID).length, 4);
      assert.deepEqual(readSentLog(BOT_ID).threads.th_t3.messages, ["m_1"]);
      assert.equal(readReadState(BOT_ID).threads.th_t3, "cursor_1");
      assert.equal(readWorktreeOptions(BOT_ID)["/dev/app-wt-CoreBot-1"].skipLfs, true);
      assert.equal(readActiveWorktreeClaims(BOT_ID).length, 1);
      const config = readNotifyConfig();
      assert.equal(findBotConfig(config, BOT_ID).key, KEY, "the webhook moved with its key and header");
      assert.equal(findBotConfig(config, "CoreBot"), null);
      assert.ok(findBotConfig(config, "GuideBot"), "another bot's entry is untouched");
      assert.deepEqual(config.wake, { [BOT_ID]: { wakePolicy: "all" } });
      assert.deepEqual(config.pauseAt, { [BOT_ID]: 15 });
      assert.equal(config.userName, "Alex");
      const sessionThreads = (bot) => Object.values(readSessionRegistry().sessions).filter((s) => s.bot === bot).map((s) => s.threadId).sort();
      assert.deepEqual(sessionThreads(BOT_ID), ["codex-th", "th_claude"]);
      assert.deepEqual(sessionThreads("GuideBot"), ["th_other"]);
      assert.equal(readTakeovers().threads.th_t3.bot, BOT_ID);
      assert.equal(readAutoResumeOptOuts().th_t3.bot, BOT_ID);
      const state = readNotifyState().state;
      assert.equal(state.threads.th_t3.bot, BOT_ID);
      assert.equal(state.threads.th_t3.payload.bot, BOT_ID, "a wake waiting to go out goes to the ID's webhook");
      assert.equal(state.pauses.th_t3.bot, BOT_ID);
      assert.equal(state.settling.th_t3.item.payload.bot, BOT_ID);
      assert.equal(readNotifyState({ backend: "codex" }).state.threads["codex-th"].bot, BOT_ID);
      const settled = settledSection("codex").threads["codex-old"];
      assert.equal(settled.bot, BOT_ID, "a settled thread comes back as the ID's");
      assert.equal(settled.record.bot, BOT_ID);
      // The watcher tracks the same threads, now under the ID, on every backend.
      assert.deepEqual(trackedThreads().filter((t) => t.bot === BOT_ID && !t.settled).map((t) => [t.threadId, t.backend]), [["th_t3", "t3"], ["th_claude", "claude"], ["codex-th", "codex"]]);
      // Another bot's threads stay its own (its logged thread, and its session cli-sessions.json had).
      assert.deepEqual(botThreads("GuideBot").map((r) => r.threadId).sort(), ["th_g", "th_other"]);
      // The name is kept for display, and as the worktree tag: the bot's existing worktrees are still its own.
      assert.equal(botDisplayName(BOT_ID), "CoreBot");
      assert.equal(botWorktreeTag(BOT_ID), "CoreBot");
      assert.deepEqual(listBotWorktrees([{ path: "/dev/app-wt-CoreBot-1" }, { path: "/dev/app-wt-CoreBot-2" }], "/dev/app", botWorktreeTag(BOT_ID)).map((w) => w.index), [1, 2]);
      assert.deepEqual(listBots().legacy, ["GuideBot"], "only the bot not moved yet is left under its name");
    });
    assert.ok(!existsSync(path.join(dir, "CoreBot.sent.json")));
    assert.ok(!existsSync(path.join(dir, "CoreBot.threads.json")), "the thread logs are in the store now");
  });

  it("run again, it finds nothing left, changes nothing and makes no backup", async () => {
    const { home, dir } = legacyHome();
    const first = await cli(home, ["bot", "migrate", "--name", "CoreBot", "--id", BOT_ID]);
    assert.equal(first.json.ok, true);
    const after = snapshot(dir);
    const again = await cli(home, ["bot", "migrate", "--name", "CoreBot", "--id", BOT_ID]);
    assert.deepEqual(again.json, { ok: true, bot: BOT_ID, name: "CoreBot", alreadyMigrated: true, moved: [], notify: [], updated: [] });
    assert.deepEqual(snapshot(dir), after);
  });

  it("refuses, changing nothing, when the ID already has a file or webhook the move would overwrite", async () => {
    for (const [what, seed] of [
      ["a sent log", (dir) => writeFileSync(path.join(dir, `${BOT_ID}.sent.json`), JSON.stringify({ threads: {} }))],
      ["a webhook", (dir) => {
        const config = JSON.parse(readFileSync(path.join(dir, "notify.json"), "utf8"));
        config.bots[BOT_ID] = { url: "https://hooks.example.com/new", key: "new", header: "Authorization" };
        writeFileSync(path.join(dir, "notify.json"), JSON.stringify(config));
      }],
    ]) {
      const { home, dir } = legacyHome();
      seed(dir);
      const before = snapshot(dir);
      const r = await cli(home, ["bot", "migrate", "--name", "CoreBot", "--id", BOT_ID]);
      assert.equal(r.code, 1, what);
      assert.equal(r.json.code, "bot-migrate-conflict", what);
      assert.match(r.json.error, /Nothing was changed/);
      assert.match(r.json.hint, what === "a webhook" ? /notify\.json "bots"/ : /sent\.json already exists/);
      assert.ok(!r.stdout.includes(KEY.split(" ")[1]));
      assert.deepEqual(snapshot(dir), before, `${what}: nothing changed, no backup`);
    }
  });

  it("refuses a second name for an ID already migrated, and a name nothing is kept under", async () => {
    const { home } = legacyHome();
    assert.equal((await cli(home, ["bot", "migrate", "--name", "CoreBot", "--id", BOT_ID])).json.ok, true);
    const second = await cli(home, ["bot", "migrate", "--name", "GuideBot", "--id", BOT_ID]);
    assert.equal(second.json.code, "bot-migrate-conflict");
    assert.match(second.json.hint, /migrated from "CoreBot"/);
    const typo = await cli(home, ["bot", "migrate", "--name", "CoreBott", "--id", OTHER_BOT_ID]);
    assert.equal(typo.json.ok, false);
    assert.match(typo.json.error, /Nothing is kept under the name "CoreBott"/);
    await withHome(home, () => assert.equal(readBots()[OTHER_BOT_ID], undefined, "the typo tagged nothing"));
    for (const args of [["--name", "CoreBot"], ["--id", BOT_ID], ["--name", BOT_ID, "--id", OTHER_BOT_ID], ["--name", "../x", "--id", BOT_ID], ["--name", "CoreBot", "--id", "CoreBot"]]) {
      const r = await cli(home, ["bot", "migrate", ...args]);
      assert.equal(r.json.ok, false, args.join(" "));
    }
  });

  it("a run cut short after it tagged the ID picks up the rest when run again", async () => {
    const { home, dir } = legacyHome();
    // As a run stopped after writing bots.json and moving the sent log: the rest is still under the name.
    writeFileSync(path.join(dir, "bots.json"), JSON.stringify({ bots: { [BOT_ID]: { name: "CoreBot", worktreeTag: "CoreBot" } } }));
    renameSync(path.join(dir, "CoreBot.sent.json"), path.join(dir, `${BOT_ID}.sent.json`));
    await withHome(home, () => {
      const out = migrateBot({ name: "CoreBot", id: BOT_ID });
      assert.equal(out.ok, true);
      assert.equal(out.alreadyMigrated, undefined);
      assert.deepEqual(out.moved.map((m) => m.to).sort(), ["read", "worktree-claims", "worktrees"].map((k) => `${BOT_ID}.${k}.json`));
      assert.deepEqual(out.notify.sort(), ["bots", "pauseAt", "wake"]);
      assert.equal(botThreads(BOT_ID).length, 4);
      assert.equal(migrateBot({ name: "CoreBot", id: BOT_ID }).alreadyMigrated, true);
    });
  });

  it("keeps a display name the bot already gave (--bot-name) and only adds the worktree tag", async () => {
    const { home, dir } = legacyHome();
    writeFileSync(path.join(dir, "bots.json"), JSON.stringify({ bots: { [BOT_ID]: { name: "Core Bot Renamed" } } }));
    const r = await cli(home, ["bot", "migrate", "--name", "CoreBot", "--id", BOT_ID]);
    assert.equal(r.json.name, "Core Bot Renamed");
    await withHome(home, () => assert.deepEqual(readBots()[BOT_ID], { name: "Core Bot Renamed", worktreeTag: "CoreBot" }));
  });

  it("runs with the watcher stopped and no lazy start meanwhile; a start already under way is refused", async () => {
    const { home } = legacyHome();
    await withHome(home, () => {
      const seen = [];
      const out = migrateBot({ name: "CoreBot", id: BOT_ID }, {
        withWatcherStopped: (fn) => withWatcherStopped((info) => (seen.push(info), fn(info)), { tryTakeSpawnLock: () => true, releaseSpawnLock: () => seen.push("released") }),
      });
      assert.equal(out.ok, true);
      assert.deepEqual(seen.map((x) => (typeof x === "object" ? { watcherStopped: x.watcherStopped, keepAlive: typeof x.keepAlive } : x)), [{ watcherStopped: false, keepAlive: "function" }, "released", "released"], "the real and the dry-run folder's locks");
      assert.throws(() => withWatcherStopped(() => assert.fail("ran"), { tryTakeSpawnLock: () => false }), (e) => e.code === "watcher-starting");
    });
  });

  it("an ID key in notify.json in another case is still the ID's: a conflict, not a second entry", async () => {
    const { home, dir } = legacyHome();
    const config = JSON.parse(readFileSync(path.join(dir, "notify.json"), "utf8"));
    config.bots[BOT_ID.toUpperCase()] = { url: "https://hooks.example.com/new", key: "new", header: "Authorization" };
    writeFileSync(path.join(dir, "notify.json"), JSON.stringify(config));
    const before = snapshot(dir);
    const r = await cli(home, ["bot", "migrate", "--name", "CoreBot", "--id", BOT_ID]);
    assert.equal(r.json.code, "bot-migrate-conflict");
    assert.deepEqual(snapshot(dir), before);
    await withHome(home, () => {
      assert.deepEqual(moveBotNotifyEntries("CoreBot", BOT_ID), { moved: ["wake", "pauseAt"], conflicts: ["bots"] }, "the locked move checks again, and moves nothing on a conflict");
    });
  });

  it("a notify.json backup that can't be secured is removed, and nothing is migrated", async () => {
    const { home, dir } = legacyHome();
    await withHome(home, () => {
      assert.throws(() => migrateBot({ name: "CoreBot", id: BOT_ID }, { secureSecretFile: () => { throw new Error("icacls failed"); } }), /icacls failed/);
      const [run] = readdirSync(path.join(dir, "migrate-backup"));
      const left = readdirSync(path.join(dir, "migrate-backup", run));
      assert.ok(!left.some((f) => f.startsWith("notify.json")), `no copy of notify.json left: ${left}`);
      assert.ok(existsSync(path.join(dir, "CoreBot.sent.json")), "nothing moved");
      assert.equal(botThreads("CoreBot").length, 4, "the threads are still the name's");
      assert.equal(findBotConfig(readNotifyConfig(), BOT_ID), null);
    });
  });

  it("an ID file made after the plan stops the run before anything moves, the webhook included", async () => {
    const { home, dir } = legacyHome();
    await withHome(home, () => {
      // The ID's thread log appears once the watcher is stopped, after the first plan (a command racing the migration).
      const appear = (fn) => withWatcherStopped((info) => {
        writeFileSync(path.join(dir, `${BOT_ID}.read.json`), JSON.stringify({ threads: {}, readAt: {} }));
        return fn(info);
      }, { tryTakeSpawnLock: () => true, releaseSpawnLock: () => {}, watchDirs: [] });
      assert.throws(() => migrateBot({ name: "CoreBot", id: BOT_ID }, { withWatcherStopped: appear }), (e) => e.code === "bot-migrate-conflict");
      assert.ok(existsSync(path.join(dir, "CoreBot.sent.json")), "no file moved");
      assert.ok(findBotConfig(readNotifyConfig(), "CoreBot"), "the webhook stayed with the files");
      assert.equal(readBots()[BOT_ID], undefined, "bots.json unchanged: the ID wasn't tagged with the name");
    });
  });

  it("stops a dry-run watcher in its own folder too", async () => {
    const { home, dir } = legacyHome();
    await withHome(home, () => {
      const dry = path.join(dir, "watch-dry-run");
      // A live process (this one's parent) with a fresh heartbeat, as a running dry-run watcher's record.
      writeFileSync(path.join(dry, "watch.pid.json"), JSON.stringify({ pid: process.ppid, heartbeatAt: new Date().toISOString(), stopCheckMs: 250 }));
      const killed = [];
      let alive = true;
      const out = withWatcherStopped((info) => info.watcherStopped, {
        tryTakeSpawnLock: () => true,
        releaseSpawnLock: () => {},
        watchDirs: [dir, dry],
        stopWaitMs: 0,
        // isPidAlive probes with signal 0; any other signal is the stop.
        kill: (pid, sig) => {
          if (sig === 0) {
            if (!alive) throw Object.assign(new Error("gone"), { code: "ESRCH" });
            return true;
          }
          killed.push(pid);
          alive = false;
          return true;
        },
      });
      assert.equal(out, true);
      assert.deepEqual(killed, [process.ppid]);
      assert.ok(!existsSync(path.join(dry, "watch.pid.json")), "its record is gone");
    });
  });

  it("holds the spawn lock of every watch folder, refreshes them while it runs, and lets go of all", async () => {
    const { home, dir } = legacyHome();
    await withHome(home, () => {
      const dry = path.join(dir, "watch-dry-run");
      const taken = [];
      const released = [];
      let touches = 0;
      const out = migrateBot({ name: "CoreBot", id: BOT_ID }, {
        withWatcherStopped: (fn) => withWatcherStopped(fn, {
          watchDirs: [dir, dry],
          tryTakeSpawnLock: (lock) => (taken.push(lock), true),
          releaseSpawnLock: (lock) => released.push(lock),
          touchSpawnLock: () => touches++,
        }),
      });
      assert.equal(out.ok, true);
      assert.deepEqual(taken, [path.join(dir, "watch.spawn.lock"), path.join(dry, "watch.spawn.lock")]);
      assert.deepEqual(released, taken);
      // Before each of the eight file locks, the notify.json and bots.json changes, and each shared file (the thread
      // store's rename among them).
      assert.ok(touches >= 8 + 2 + out.updated.length, `refreshed ${touches} times`);
      // A start under way in either folder: refused, and the lock already taken is let go.
      const got = [];
      const freed = [];
      assert.throws(() => withWatcherStopped(() => assert.fail("ran"), {
        watchDirs: [dir, dry],
        tryTakeSpawnLock: (lock) => (got.push(lock), lock.startsWith(dry) ? false : true),
        releaseSpawnLock: (lock) => freed.push(lock),
      }), (e) => e.code === "watcher-starting");
      assert.deepEqual(freed, [path.join(dir, "watch.spawn.lock")]);
    });
  });

  it("bot list names the old names still to move", async () => {
    const { home } = legacyHome({ migrated: false });
    const before = await cli(home, ["bot", "list"]);
    assert.deepEqual(before.json, { ok: true, bots: [], legacy: ["CoreBot", "GuideBot"] });
    assert.ok(!before.stdout.includes(URL_PATH));
    await cli(home, ["bot", "migrate", "--name", "CoreBot", "--id", BOT_ID]);
    const after = await cli(home, ["bot", "list"]);
    assert.deepEqual(after.json, { ok: true, bots: [{ id: BOT_ID, name: "CoreBot", webhook: true, threads: 4 }], legacy: ["GuideBot"] });
  });
});
