// The tray's Update (lib/watcher/self-update.js) against real temporary git repositories: this install is `app`
// (on main, cloned from a bare origin). The restart is a fake: nothing here stops or starts a watcher.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { commitFile, gitIn, makeRepos } from "./repo-helpers.js";
import { createAutoUpdater, createSelfUpdater, HANDOFF_MAX_AGE_MS, spawnRestarter, takeUpdateHandoff, updateInstall } from "../lib/watcher/self-update.js";
import { autoUpdateSettings, DEFAULT_AUTO_UPDATE_MINUTES } from "../lib/state/settings.js";
import { EventEmitter } from "node:events";
import { readJsonSafe } from "../lib/json-store.js";
import { restartWatcher } from "../lib/repo/sync.js";
import { runProcess } from "../lib/repo/run.js";

const free = { holders: async () => ({ holders: [], warnings: [] }) };
const short = (sha) => sha.slice(0, 7);

/** A new commit on origin/main, pushed from the bot's worktree; returns it. */
function landOnMain(r, file = "landed.txt") {
  const sha = commitFile(r.wt, file, "x\n");
  gitIn(r.wt, "push", "-q", "origin", "HEAD:main");
  return sha;
}

/**
 * An updater for the install `r.app` with a fake restart, its pid record (`status`), every record it wrote
 * (`written`) and the restarts it asked for.
 */
function updater(r, extra = {}) {
  const handoffFile = path.join(r.root, "watch.update.json");
  const status = { pid: process.pid, update: null };
  const written = [];
  const restarts = [];
  const logs = [];
  const timers = [];
  const u = createSelfUpdater(
    { status, writeStatus: () => written.push(structuredClone(status.update)), log: (event, fields = {}) => logs.push({ event, ...fields }) },
    {
      installDir: r.app,
      handoffFile,
      spawnRestart: async () => (restarts.push(Date.now()), 4242),
      // The restart watchdog never fires on its own here (`timers` lets a test fire it).
      later: (fn) => (timers.push(fn), null),
      ...free,
      ...extra,
    },
  );
  return { u, status, written, restarts, logs, timers, handoffFile };
}

describe("tray Update", () => {
  it("already up to date: says so at HEAD, and doesn't restart", async () => {
    const r = makeRepos();
    const head = gitIn(r.app, "rev-parse", "HEAD");
    const t = updater(r);
    const out = await t.u.run();
    assert.equal(out.state, "up-to-date");
    assert.equal(out.message, `Up to date at ${short(head)}`);
    assert.equal(out.head, head);
    assert.deepEqual(t.written.map((w) => w.state), ["running", "up-to-date"], "Updating… shows first");
    assert.equal(t.written[0].message, "Updating…");
    assert.equal(t.restarts.length, 0);
    assert.equal(existsSync(t.handoffFile), false);
    assert.equal(gitIn(r.app, "rev-parse", "HEAD"), head);
  });

  it("fast-forwards to origin/main, leaves the handoff and starts the restart once", async () => {
    const r = makeRepos();
    const before = gitIn(r.app, "rev-parse", "HEAD");
    const landed = landOnMain(r);
    writeFileSync(path.join(r.app, "scratch.txt"), "keep me\n");
    const t = updater(r);
    const out = await t.u.run();
    assert.equal(gitIn(r.app, "rev-parse", "HEAD"), landed, "fast-forwarded");
    assert.equal(readFileSync(path.join(r.app, "scratch.txt"), "utf8"), "keep me\n", "untracked files are left alone");
    assert.deepEqual([out.state, out.message, out.head], ["restarting", `Restarting on ${short(landed)}…`, landed]);
    assert.equal(t.restarts.length, 1);
    const handoff = readJsonSafe(t.handoffFile, () => null);
    assert.deepEqual([handoff.from, handoff.to, handoff.pid], [before, landed, process.pid]);
    // It is about to be stopped: another click does nothing.
    assert.equal((await t.u.run()).state, "restarting");
    assert.equal(t.restarts.length, 1);
    assert.ok(t.logs.some((l) => l.event === "update-busy"));
  });

  it("refuses over uncommitted changes: nothing moves, nothing restarts", async () => {
    const r = makeRepos();
    landOnMain(r);
    writeFileSync(path.join(r.app, "package.json"), "{}\n");
    const head = gitIn(r.app, "rev-parse", "HEAD");
    const t = updater(r);
    const out = await t.u.run();
    assert.deepEqual([out.state, out.code, out.message], ["refused", "sync-dirty", "Not updated: uncommitted changes"]);
    assert.equal(gitIn(r.app, "rev-parse", "HEAD"), head);
    assert.equal(readFileSync(path.join(r.app, "package.json"), "utf8"), "{}\n");
    assert.equal(t.restarts.length, 0);
    assert.equal(existsSync(t.handoffFile), false);
    assert.ok(t.logs.some((l) => l.event === "update-done" && /uncommitted changes/.test(l.error)), "the full reason is logged");
    // Not busy any more: the next click runs again.
    assert.equal((await t.u.run()).state, "refused");
  });

  it("refuses a diverged main: nothing moves, nothing restarts", async () => {
    const r = makeRepos();
    const local = commitFile(r.app, "local.txt", "mine\n");
    landOnMain(r);
    const t = updater(r);
    const out = await t.u.run();
    assert.deepEqual([out.state, out.code], ["refused", "sync-diverged"]);
    assert.equal(out.message, "Not updated: main has diverged from origin/main");
    assert.equal(gitIn(r.app, "rev-parse", "HEAD"), local);
    assert.equal(t.restarts.length, 0);
  });

  it("a main only ahead of origin's is up to date", async () => {
    const r = makeRepos();
    const local = commitFile(r.app, "local.txt", "mine\n");
    const out = await updateInstall({}, { installDir: r.app, ...free });
    assert.deepEqual([out.state, out.message], ["up-to-date", `Up to date at ${short(local)} (ahead of origin/main)`]);
  });

  it("refuses an install on another branch, never switching it", async () => {
    const r = makeRepos();
    gitIn(r.app, "switch", "-q", "-c", "local-work");
    landOnMain(r);
    const out = await updateInstall({}, { installDir: r.app, ...free });
    assert.deepEqual([out.state, out.code, out.message], ["refused", "update-not-main", "Not updated: on local-work, not main"]);
    assert.equal(gitIn(r.app, "branch", "--show-current"), "local-work");
  });

  it("refuses a checkout a thread holds", async () => {
    const r = makeRepos();
    landOnMain(r);
    const holders = async () => ({ holders: [{ backend: "t3", threadId: "th_1", reason: "th_1 is running there" }], warnings: [] });
    const out = await updateInstall({}, { installDir: r.app, holders });
    assert.deepEqual([out.state, out.code, out.message], ["refused", "sync-held", "Not updated: a thread holds this checkout"]);
  });

  it("refuses an install that isn't a git checkout", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-not-git-"));
    try {
      const out = await updateInstall({}, { installDir: dir, ...free });
      assert.deepEqual([out.state, out.code], ["refused", "update-not-git"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("up to date but the running code is older than the checkout's (pulled by hand): restarts on it", async () => {
    const r = makeRepos();
    const head = gitIn(r.app, "rev-parse", "HEAD");
    const t = updater(r, { isStale: () => true });
    const out = await t.u.run();
    assert.deepEqual([out.state, out.head], ["restarting", head]);
    assert.equal(t.restarts.length, 1);
  });

  it("running code behind an up-to-date checkout with uncommitted changes: refuses, rather than restart into them", async () => {
    const r = makeRepos();
    writeFileSync(path.join(r.app, "package.json"), "{}\n");
    const t = updater(r, { isStale: () => true });
    const out = await t.u.run();
    assert.deepEqual([out.state, out.code, out.message], ["refused", "sync-dirty", "Not updated: uncommitted changes"]);
    assert.equal(t.restarts.length, 0);
    assert.equal(existsSync(t.handoffFile), false);
    assert.equal(readFileSync(path.join(r.app, "package.json"), "utf8"), "{}\n");
  });

  it("a restart that can't start: says the update went through but the restart failed, and drops the handoff", async () => {
    const r = makeRepos();
    const landed = landOnMain(r);
    // The checkout's code is newer than the running watcher's from here on (runtime.js compares code stamps).
    const t = updater(r, {
      isStale: () => true,
      spawnRestart: async () => {
        throw new Error("spawn EACCES");
      },
    });
    const out = await t.u.run();
    assert.equal(out.state, "failed");
    assert.equal(out.message, `Updated to ${short(landed)}, but the restart failed: spawn EACCES`);
    assert.equal(existsSync(t.handoffFile), false);
    // A later click tries the restart again: the checkout is up to date, but the running code is behind it.
    assert.equal((await t.u.run()).state, "failed");
    assert.equal(t.logs.filter((l) => l.event === "update-restart-failed").length, 2);
  });
});

describe("tray Update: a restart that doesn't happen", () => {
  it("a restarter that can't start (spawn's async error) ends as failed, and Update is offered again", async () => {
    const r = makeRepos();
    const landed = landOnMain(r);
    // The real spawnRestarter, with a Node that isn't there: spawn reports ENOENT only through its error event.
    const t = updater(r, { isStale: () => true, spawnRestart: () => spawnRestarter({ execPath: path.join(r.root, "no-such-node") }) });
    const out = await t.u.run();
    assert.equal(out.state, "failed");
    assert.match(out.message, new RegExp(`^Updated to ${short(landed)}, but the restart failed: `));
    assert.match(t.logs.find((l) => l.event === "update-restart-failed").error, /ENOENT/);
    assert.equal(existsSync(t.handoffFile), false);
    assert.equal((await t.u.run()).state, "failed", "not stuck as restarting: the next click runs");
    assert.equal(t.logs.filter((l) => l.event === "update-start").length, 2);
  });

  it("a restarter that starts but never stops this watcher: after the timeout it is failed, and Update is offered again", async () => {
    const r = makeRepos();
    const landed = landOnMain(r);
    const t = updater(r, { isStale: () => true });
    assert.equal((await t.u.run()).state, "restarting");
    assert.equal((await t.u.run()).state, "restarting", "busy while the restart may still come");
    assert.equal(t.timers.length, 1);
    t.timers[0]();
    assert.equal(t.status.update.state, "failed");
    assert.match(t.status.update.message, new RegExp(`^Updated to ${short(landed)}, but the restart failed: this watcher is still running`));
    assert.equal(existsSync(t.handoffFile), false, "no stale note for a later watcher");
    assert.equal((await t.u.run()).state, "restarting", "the next click tries again");
    assert.equal(t.restarts.length, 2);
  });
});

describe("tray Update: the restart owed after a failed one", () => {
  it("a fast-forward that changed no code (only the icons) and whose restart failed: the next click restarts", async () => {
    const r = makeRepos();
    const landed = landOnMain(r, "tray.ico");
    let fail = true;
    // The code stamp never moves here (isStale is false throughout): only assets came in.
    const t = updater(r, {
      isStale: () => false,
      spawnRestart: async () => {
        if (fail) throw new Error("spawn EAGAIN");
        t.restarts.push(Date.now());
        return 4242;
      },
    });
    assert.equal((await t.u.run()).state, "failed");
    fail = false;
    const again = await t.u.run();
    assert.deepEqual([again.state, again.head], ["restarting", landed], "not 'Up to date': the restart is still owed");
    assert.equal(t.restarts.length, 1);
  });
});

describe("watch --restart (restartWatcher), against a fake supervisor", () => {
  /** A watcher folder with no watcher, and a spawn that records its args and writes the new watcher's record. */
  function supervisorDeps(r) {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-restart-"));
    const pidFile = path.join(dir, "watch.pid.json");
    const spawns = [];
    const deps = {
      pidFile,
      lastFile: path.join(dir, "watch.last.json"),
      installDir: r.app,
      tryTakeSpawnLock: () => true,
      spawn: (cmd, args) => {
        spawns.push(args);
        // This process stands in for the new watcher: alive, and its record is there at once.
        writeFileSync(pidFile, JSON.stringify({ pid: process.pid, heartbeatAt: new Date().toISOString(), dryRun: args.includes("--dry-run") }));
        return { pid: process.pid, unref() {} };
      },
    };
    return { dir, deps, spawns };
  }

  it("--dry-run starts a dry run even when no dry-run watcher was running", async () => {
    const r = makeRepos();
    const s = supervisorDeps(r);
    try {
      const out = await restartWatcher({ oldHead: null, dryRun: true }, s.deps);
      assert.equal(s.spawns.length, 1);
      assert.ok(s.spawns[0].includes("--dry-run"), `spawned without --dry-run: ${s.spawns[0].join(" ")}`);
      assert.deepEqual([out.oldPid, out.newPid, out.running], [null, process.pid, true]);
      assert.equal(out.newHead, gitIn(r.app, "rev-parse", "HEAD"));
    } finally {
      rmSync(s.dir, { recursive: true, force: true });
    }
  });

  it("without --dry-run, nothing running: a real watcher (the stopped one's mode is kept otherwise)", async () => {
    const r = makeRepos();
    const s = supervisorDeps(r);
    try {
      await restartWatcher({ oldHead: null }, s.deps);
      assert.equal(s.spawns[0].includes("--dry-run"), false);
    } finally {
      rmSync(s.dir, { recursive: true, force: true });
    }
  });
});

describe("the auto-update (a newer main merged on the other computer)", () => {
  it("fast-forwards and restarts by itself, marking the handoff as automatic, without the tray's Updating…", async () => {
    const r = makeRepos();
    const landed = landOnMain(r);
    const t = updater(r);
    const out = await t.u.run({ auto: true });
    assert.equal(gitIn(r.app, "rev-parse", "HEAD"), landed);
    assert.equal(out.state, "restarting");
    assert.equal(t.restarts.length, 1);
    assert.deepEqual(t.written.map((w) => w.state), ["restarting"], "no Updating… flash on the tray");
    assert.equal(readJsonSafe(t.handoffFile, () => null).auto, true);
    assert.ok(t.logs.some((l) => l.event === "auto-update-done" && l.state === "restart"));
  });

  it("up to date, or refused: the tray's status is left alone, and the same outcome is logged once", async () => {
    const r = makeRepos();
    const t = updater(r);
    await t.u.run({ auto: true });
    await t.u.run({ auto: true });
    assert.equal(t.status.update, null);
    assert.deepEqual(t.written, []);
    assert.equal(t.logs.filter((l) => l.event === "auto-update-done").length, 1);
    assert.equal(t.restarts.length, 0);
    // Uncommitted changes to a tracked file: never fast-forwarded over.
    const head = gitIn(r.app, "rev-parse", "HEAD");
    landOnMain(r);
    writeFileSync(path.join(r.app, "package.json"), "{}\n");
    await t.u.run({ auto: true });
    assert.equal(gitIn(r.app, "rev-parse", "HEAD"), head);
    assert.equal(readFileSync(path.join(r.app, "package.json"), "utf8"), "{}\n");
    assert.equal(t.restarts.length, 0);
    assert.ok(t.logs.some((l) => l.event === "auto-update-done" && l.code === "sync-dirty"));
  });

  it("an up-to-date check runs seven git commands, only the branch asked twice (again after the fetch)", async () => {
    const r = makeRepos();
    const asked = [];
    const run = (cmd, args, o) => (asked.push(args.join(" ")), runProcess(cmd, args, o));
    const out = await updateInstall({ auto: true }, { installDir: r.app, run, ...free });
    assert.equal(out.state, "up-to-date");
    assert.equal(out.from, out.to);
    assert.equal(out.to, gitIn(r.app, "rev-parse", "HEAD"));
    assert.equal(asked.length, 7, asked.join("\n"));
    assert.equal(new Set(asked).size, asked.length - 1, "one repeat: the branch, read again right before anything moves");
  });

  it("never restarts for code pulled by hand, and never moves an install on another branch", async () => {
    const r = makeRepos();
    const t = updater(r, { isStale: () => true });
    assert.equal(await t.u.run({ auto: true }), null, "the tray status untouched");
    assert.equal(t.restarts.length, 0);
    gitIn(r.app, "switch", "-q", "-c", "local-work");
    const head = gitIn(r.app, "rev-parse", "HEAD");
    landOnMain(r);
    await t.u.run({ auto: true });
    assert.equal(gitIn(r.app, "rev-parse", "HEAD"), head);
    assert.equal(gitIn(r.app, "branch", "--show-current"), "local-work");
    assert.equal(t.restarts.length, 0);
  });

  it("work that started during the fetch defers the restart to the next idle check, which then restarts (Codex review)", async () => {
    const r = makeRepos();
    const landed = landOnMain(r);
    const t = updater(r);
    await t.u.run({ auto: true, isIdle: () => false });
    assert.equal(gitIn(r.app, "rev-parse", "HEAD"), landed, "the fast-forward stands");
    assert.equal(t.restarts.length, 0, "no restart while busy");
    assert.ok(t.logs.some((l) => l.event === "auto-update-restart-deferred"));
    await t.u.run({ auto: true, isIdle: () => true });
    assert.equal(t.restarts.length, 1, "the owed restart");
  });

  it("never moves an install that is a linked worktree on main (Codex review)", async () => {
    const r = makeRepos();
    gitIn(r.app, "switch", "-q", "-c", "elsewhere");
    const linked = path.join(r.root, "install-wt");
    gitIn(r.app, "worktree", "add", "-q", linked, "main");
    const head = gitIn(linked, "rev-parse", "HEAD");
    landOnMain(r);
    const t = updater({ ...r, app: linked });
    await t.u.run({ auto: true });
    assert.equal(gitIn(linked, "rev-parse", "HEAD"), head);
    assert.equal(t.restarts.length, 0);
    assert.ok(t.logs.some((l) => l.event === "auto-update-done" && l.code === "update-linked-worktree"));
  });

  it("runs only while the watcher is idle and the setting is on, on its interval", async () => {
    let idle = false;
    let on = true;
    let updates = 0;
    const logs = [];
    let every = null;
    const a = createAutoUpdater(
      { update: async () => updates++, isIdle: () => idle, enabled: () => on, everyMs: 5 * 60_000, log: (event) => logs.push(event) },
      { every: (fn, ms) => ((every = { fn, ms }), null) },
    );
    a.start();
    assert.equal(every.ms, 5 * 60_000);
    assert.equal(await a.tick(), "busy");
    assert.equal(await a.tick(), "busy");
    assert.deepEqual(logs, ["auto-update-wait-busy"], "logged once while it waits");
    idle = true;
    assert.equal(await every.fn(), "ran");
    on = false;
    assert.equal(await a.tick(), "off");
    assert.equal(updates, 1);
    const failing = createAutoUpdater({ update: async () => { throw new Error("boom"); }, isIdle: () => true, everyMs: 1, log: (event) => logs.push(event) });
    assert.equal(await failing.tick(), "failed");
    assert.ok(logs.includes("auto-update-failed"));
  });

  it("the setting: on by default every 5 minutes; off in settings.json or GROKBOT_DISPATCHER_AUTO_UPDATE=0; minutes clamped", () => {
    assert.deepEqual(autoUpdateSettings({}, {}), { enabled: true, everyMs: DEFAULT_AUTO_UPDATE_MINUTES * 60_000 });
    assert.equal(autoUpdateSettings({ autoUpdate: false }, {}).enabled, false);
    assert.equal(autoUpdateSettings({}, { GROKBOT_DISPATCHER_AUTO_UPDATE: "0" }).enabled, false);
    assert.equal(autoUpdateSettings({}, { GROKBOT_DISPATCHER_AUTO_UPDATE: "1" }).enabled, true);
    assert.equal(autoUpdateSettings({ autoUpdateMinutes: 30 }, {}).everyMs, 30 * 60_000);
    assert.equal(autoUpdateSettings({ autoUpdateMinutes: 0.01 }, {}).everyMs, 60_000);
    assert.equal(autoUpdateSettings({ autoUpdateMinutes: "soon" }, {}).everyMs, DEFAULT_AUTO_UPDATE_MINUTES * 60_000);
  });
});

describe("after the restart", () => {
  const at = Date.parse("2026-10-30T00:00:00.000Z");
  const handoff = (dir, fields) => {
    const file = path.join(dir, "watch.update.json");
    writeFileSync(file, JSON.stringify({ from: "a".repeat(40), to: "b".repeat(40), pid: 1, at: new Date(at).toISOString(), ...fields }));
    return file;
  };
  const take = (file, head, now = at + 5000) => takeUpdateHandoff({ handoffFile: file, head: async () => head, now: () => now });

  it("the new watcher says what it was updated to, once", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-handoff-"));
    try {
      const file = handoff(dir);
      const u = await take(file, "b".repeat(40));
      assert.deepEqual([u.state, u.message, u.to], ["updated", "Updated to bbbbbbb", "b".repeat(40)]);
      const auto = await take(handoff(dir, { auto: true }), "b".repeat(40));
      assert.deepEqual([auto.message, auto.auto], ["Auto-updated to bbbbbbb", true]);
      assert.equal(existsSync(file), false, "read once");
      assert.equal(await take(file, "b".repeat(40)), null);
      // Only the running code was behind: restarted, not updated.
      assert.equal((await take(handoff(dir, { from: "b".repeat(40) }), "b".repeat(40))).message, "Restarted on bbbbbbb");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("an old handoff, or one for another commit, says nothing", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-handoff-"));
    try {
      assert.equal(await take(handoff(dir), "b".repeat(40), at + HANDOFF_MAX_AGE_MS + 1), null);
      assert.equal(await take(handoff(dir), "c".repeat(40)), null);
      assert.equal(await take(handoff(dir), null), null, "no git checkout");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the restart runs `watch --restart` from this install's bin, detached", async () => {
    const calls = [];
    const child = Object.assign(new EventEmitter(), { pid: 77, unref() {} });
    const started = spawnRestarter({ spawn: (cmd, args, opts) => (calls.push({ cmd, args, opts }), setImmediate(() => child.emit("spawn")), child) });
    assert.equal(await started, 77);
    assert.equal(calls[0].cmd, process.execPath);
    assert.match(calls[0].args[0], /bin[\\/]grokbot-dispatcher\.mjs$/);
    assert.deepEqual(calls[0].args.slice(1), ["watch", "--restart"]);
    assert.equal(calls[0].opts.detached, true);
    assert.equal(calls[0].opts.stdio, "ignore");
  });
});
