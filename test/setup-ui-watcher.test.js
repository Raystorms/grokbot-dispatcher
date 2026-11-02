// The setup page's watcher buttons (lib/setup-ui/watcher-control.js, POST /api/watcher): Start, Stop, Update and Check
// for updates against a stand-in watcher in its own detached process (not this process's child, as the real one isn't
// the page's) and real temporary git repositories for the install; the endpoint's checks; and the Config tab's buttons
// as the page's script runs them.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { commitFile, gitIn, makeRepos } from "./repo-helpers.js";
import { cookiesFrom, fakePage, runPage } from "./setup-ui-helpers.js";
import { createWatcherControl } from "../lib/setup-ui/watcher-control.js";
import { createSetupActions } from "../lib/setup-ui/actions.js";
import { createSetupServer } from "../lib/setup-ui/server.js";
import { watcherOutcome } from "../lib/setup-ui/page-client.js";
import { readJsonSafe } from "../lib/json-store.js";
import { isPidAlive } from "../lib/process-util.js";
import { readPidFile } from "../lib/watcher/supervisor.js";

const free = { holders: async () => ({ holders: [], warnings: [] }) };
const held = { holders: async () => ({ holders: [{ backend: "t3", threadId: "th_1", reason: "thread th_1 is not settled (idle)" }], warnings: [] }) };
const lib = (f) => JSON.stringify(pathToFileURL(path.resolve("lib", f)).href);

/**
 * Starts a stand-in watcher for the pid record `pidFile`, detached and through a short-lived launcher, so its parent
 * is not this process (as the real watcher's isn't the page's): it records this checkout's bin and code stamp (so it
 * isn't outdated), beats every second and exits once its record is removed, as the real one does. Returns its pid.
 */
function launchStandIn(pidFile) {
  const script = `
    import { existsSync, writeFileSync } from "node:fs";
    import { BIN_PATH, codeStamp, exitWhenStopped } from ${lib("watcher/supervisor.js")};
    const pidFile = ${JSON.stringify(pidFile)};
    const stamp = codeStamp();
    const startedAt = new Date().toISOString();
    const write = () => writeFileSync(pidFile, JSON.stringify({ pid: process.pid, startedAt, heartbeatAt: new Date().toISOString(), codeStamp: stamp, binPath: BIN_PATH, stopCheckMs: 100 }));
    write();
    exitWhenStopped({ pidFile, everyMs: 100 });
    // The heartbeat: only while its record is there (a removed record is a stop).
    setInterval(() => { if (existsSync(pidFile)) write(); }, 1000);
  `;
  const launcher = `
    const { spawn } = require("node:child_process");
    const c = spawn(process.execPath, ["--input-type=module", "-e", ${JSON.stringify(script)}], { detached: true, stdio: "ignore" });
    c.unref();
    console.log(c.pid);
  `;
  return Number(execFileSync(process.execPath, ["-e", launcher], { encoding: "utf8" }).trim());
}

const waitUntil = async (fn, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
};

/** The supervisor's deps for a watcher folder in `dir`: its own pid record and lock, and a spawn that starts a stand-in. */
function watcherDeps(dir, r, extra = {}) {
  const pidFile = path.join(dir, "watch.pid.json");
  const spawned = [];
  return {
    pidFile,
    lastFile: path.join(dir, "watch.last.json"),
    handoffFile: path.join(dir, "watch.update.json"),
    tryTakeSpawnLock: () => true,
    releaseSpawnLock: () => {},
    spawn: (_cmd, args) => {
      const pid = launchStandIn(pidFile);
      spawned.push({ pid, args });
      return { pid, unref() {} };
    },
    installDir: r.app,
    ...free,
    spawned,
    ...extra,
  };
}

function landOnMain(r, file = "landed.txt") {
  const sha = commitFile(r.wt, file, "x\n");
  gitIn(r.wt, "push", "-q", "origin", "HEAD:main");
  return sha;
}

describe("the page's watcher controls, against a stand-in watcher", () => {
  let dir;
  let r;
  let deps;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "gd-page-watcher-"));
    r = makeRepos();
    deps = watcherDeps(dir, r);
  });
  afterEach(() => {
    // Anything still running from a test goes, by its pid.
    for (const { pid } of deps.spawned) if (isPidAlive(pid)) process.kill(pid);
    rmSync(dir, { recursive: true, force: true });
    rmSync(r.root, { recursive: true, force: true });
  });

  it("Start runs it detached, Stop ends it by its pid record, and the status says so each time", async () => {
    const control = createWatcherControl(deps);
    const started = await control.run({ action: "start" });
    assert.equal(started.state, "started", started.message);
    const pid = started.pid;
    assert.ok(isPidAlive(pid));
    assert.equal(readPidFile(deps).pid, pid);
    const s1 = await control.status();
    assert.equal(s1.install.head, gitIn(r.app, "rev-parse", "HEAD"));
    assert.deepEqual([s1.install.branch, s1.install.behind, s1.ownWatcher, s1.busy, s1.last.action], ["main", 0, true, null, "start"]);

    // A second Start while it runs starts nothing.
    assert.deepEqual([(await control.run({ action: "start" })).state, deps.spawned.length], ["running", 1]);

    const stopped = await control.run({ action: "stop" });
    assert.deepEqual([stopped.state, stopped.pid], ["stopped", pid]);
    assert.ok(await waitUntil(() => !isPidAlive(pid)), "the watcher exited");
    assert.equal(existsSync(deps.pidFile), false);
    assert.equal((await control.run({ action: "stop" })).state, "not-running");
    const page = createSetupActions({}, { ...deps, backends: [], configFile: path.join(dir, "notify.json"), settingsFile: path.join(dir, "settings.json") });
    assert.equal((await page.gatherStatus()).watcher.running, false, "the page's status after the stop");
  });

  it("Update fast-forwards the install and restarts the watcher: new pid, old one gone, old and new HEAD", async () => {
    const control = createWatcherControl(deps);
    const oldPid = (await control.run({ action: "start" })).pid;
    const before = gitIn(r.app, "rev-parse", "HEAD");
    const landed = landOnMain(r);
    const out = await control.run({ action: "update" });
    assert.equal(out.state, "updated", out.message);
    assert.deepEqual([out.from, out.to], [before, landed]);
    assert.equal(gitIn(r.app, "rev-parse", "HEAD"), landed);
    assert.equal(out.restarted.oldPid, oldPid);
    assert.notEqual(out.restarted.newPid, oldPid);
    assert.equal(out.restarted.running, true);
    assert.match(out.message, new RegExp(`Updated ${before.slice(0, 7)} → ${landed.slice(0, 7)}; watcher restarted \\(pid ${oldPid} → ${out.restarted.newPid}\\)`));
    assert.ok(await waitUntil(() => !isPidAlive(oldPid)), "the old watcher exited");
    assert.equal(readPidFile(deps).pid, out.restarted.newPid);
    // The new watcher's tray (Windows, macOS) shows "Updated to …" from this note.
    assert.deepEqual([readJsonSafe(deps.handoffFile, () => null)?.to], [landed]);
    const s = await control.status();
    assert.deepEqual([s.install.head, s.install.behind], [landed, 0]);
  });

  it("Update refuses over uncommitted changes, a diverged main or a thread holding the checkout: nothing moves, the watcher keeps running", async () => {
    const control = createWatcherControl(deps);
    const pid = (await control.run({ action: "start" })).pid;
    landOnMain(r);
    const head = gitIn(r.app, "rev-parse", "HEAD");

    writeFileSync(path.join(r.app, "package.json"), "{}\n");
    const dirty = await control.run({ action: "update" });
    assert.deepEqual([dirty.state, dirty.code, dirty.message], ["refused", "sync-dirty", "Not updated: uncommitted changes"]);
    assert.match(dirty.detail, /uncommitted changes \(.*package\.json/, "the full reason too");
    gitIn(r.app, "checkout", "--", "package.json");

    const heldOut = await createWatcherControl({ ...deps, ...held }).run({ action: "update" });
    assert.deepEqual([heldOut.state, heldOut.code], ["refused", "sync-held"]);
    assert.match(heldOut.detail, /th_1 is not settled/);

    commitFile(r.app, "local.txt", "mine\n");
    const diverged = await control.run({ action: "update" });
    assert.deepEqual([diverged.state, diverged.code], ["refused", "sync-diverged"]);

    assert.notEqual(gitIn(r.app, "rev-parse", "HEAD~1"), gitIn(r.app, "rev-parse", "origin/main"), "main was never fast-forwarded");
    assert.equal(gitIn(r.app, "rev-parse", "HEAD~1"), head);
    assert.equal(readPidFile(deps).pid, pid, "the same watcher runs");
    assert.ok(isPidAlive(pid));
    assert.equal(deps.spawned.length, 1);
  });

  it("Update with the watcher stopped fast-forwards and leaves it stopped", async () => {
    const control = createWatcherControl(deps);
    const landed = landOnMain(r);
    const out = await control.run({ action: "update" });
    assert.equal(out.state, "updated");
    assert.match(out.message, /The watcher is stopped: Start runs the new code/);
    assert.equal(gitIn(r.app, "rev-parse", "HEAD"), landed);
    assert.equal(deps.spawned.length, 0);
    assert.equal(existsSync(deps.pidFile), false);
  });

  it("Update restarts a watcher a thread command started while it fetched (it was stopped when Update began)", async () => {
    let lazyPid = null;
    const control = createWatcherControl({
      ...deps,
      // A lazy start by a thread command lands while Update is fetching.
      updateInstall: async (opts, d) => {
        lazyPid = launchStandIn(deps.pidFile);
        deps.spawned.push({ pid: lazyPid });
        await waitUntil(() => readPidFile(deps)?.pid === lazyPid);
        const { updateInstall } = await import("../lib/watcher/self-update.js");
        return updateInstall(opts, d);
      },
    });
    const landed = landOnMain(r);
    const out = await control.run({ action: "update" });
    assert.equal(out.state, "updated", out.message);
    assert.equal(out.to, landed);
    assert.equal(out.restarted?.oldPid, lazyPid, "the watcher started meanwhile was restarted, not reported as stopped");
    assert.ok(await waitUntil(() => !isPidAlive(lazyPid)), "the old-code watcher exited");
    assert.equal(readPidFile(deps).pid, out.restarted.newPid);
  });

  it("the status reads local refs only; Check for updates fetches, and then says what Update would get", async () => {
    const control = createWatcherControl(deps);
    // Pushed from another clone (the bot worktree shares the install's refs): the install learns of it only by a fetch.
    const elsewhere = path.join(r.root, "elsewhere");
    gitIn(r.root, "clone", "-q", r.origin, elsewhere);
    commitFile(elsewhere, "one.txt", "1\n");
    commitFile(elsewhere, "two.txt", "2\n", { push: "main" });
    assert.equal((await control.status()).install.behind, 0, "not fetched yet");
    const out = await control.run({ action: "check" });
    assert.equal(out.state, "checked");
    assert.match(out.message, /origin\/main is 2 commits ahead of [0-9a-f]{7}: Update fetches them/);
    const s = await control.status();
    assert.equal(s.install.behind, 2);
    assert.ok(s.install.fetchedAt);
  });

  it("one action at a time: another while one runs is refused", async () => {
    let release;
    const control = createWatcherControl({ ...deps, updateInstall: () => new Promise((res) => (release = res)) });
    const first = control.run({ action: "update" });
    await waitUntil(() => release);
    assert.equal((await control.status()).busy, "update");
    await assert.rejects(control.run({ action: "stop" }), (e) => e.code === "watcher-busy");
    release({ state: "up-to-date", message: "Up to date at abc1234", from: "a", to: "a" });
    assert.equal((await first).state, "up-to-date");
    assert.equal((await control.status()).busy, null);
    await assert.rejects(control.run({ action: "kill" }), /one of start, stop, update, check/);
  });

  it("a watcher from another checkout is stopped by Stop but left running by Update", async () => {
    const other = { running: true, pid: 4242, binPath: path.join(r.root, "elsewhere", "bin", "grokbot-dispatcher.mjs"), outdated: false };
    const control = createWatcherControl({ ...deps, watcherStatus: () => other });
    landOnMain(r);
    const out = await control.run({ action: "update" });
    assert.match(out.message, /pid 4242\) is another checkout's, so it was left running/);
    assert.equal(deps.spawned.length, 0);
    assert.equal((await control.status()).ownWatcher, false);
  });
});

describe("POST /api/watcher", () => {
  let srv;
  let base;
  let ran;
  async function start(mode = "status") {
    ran = [];
    const actions = {
      gatherStatus: async () => ({ watcher: { running: true } }),
      watcherAction: async ({ action }) => {
        ran.push(action);
        if (action === "update") return { action, state: "refused", code: "sync-dirty", message: "Not updated: uncommitted changes", detail: "the checkout has uncommitted changes (M package.json)" };
        return { action, state: "stopped", message: "Watcher stopped (pid 4242)", pid: 4242 };
      },
    };
    srv = createSetupServer({ bot: mode === "status" ? null : "b", mode, actions });
    const info = await srv.start();
    base = `http://127.0.0.1:${info.port}`;
    const res = await fetch(info.url);
    const cookies = cookiesFrom(res);
    return { cookie: cookies.join("; "), csrf: cookies.find((c) => c.startsWith("gd_csrf_")).split("=")[1] };
  }
  const post = (s, body, headers = {}) =>
    fetch(`${base}/api/watcher`, { method: "POST", headers: { Origin: base, "Content-Type": "application/json", Cookie: s.cookie, "X-CSRF-Token": s.csrf, ...headers }, body: JSON.stringify(body) });
  afterEach(async () => {
    await srv?.close("test-end");
    srv = null;
  });

  it("runs the action with the session, exact Origin, JSON and CSRF token, and answers its result (a refusal with its reason)", async () => {
    const s = await start();
    const stop = await post(s, { action: "stop" });
    assert.equal(stop.status, 200);
    assert.deepEqual(await stop.json(), { ok: true, action: "stop", state: "stopped", message: "Watcher stopped (pid 4242)", pid: 4242 });
    const update = await (await post(s, { action: "update" })).json();
    assert.deepEqual([update.ok, update.state, update.code], [true, "refused", "sync-dirty"]);
    assert.deepEqual(ran, ["stop", "update"]);
  });

  it("refuses without the Origin, with another Origin, without the CSRF token or the session, or as a GET; nothing runs", async () => {
    const s = await start();
    assert.equal((await post(s, { action: "stop" }, { Origin: "" })).status, 403);
    assert.equal((await post(s, { action: "stop" }, { Origin: "http://evil.example.com" })).status, 403);
    assert.equal((await post(s, { action: "stop" }, { "X-CSRF-Token": "0".repeat(64) })).status, 403);
    assert.equal((await post(s, { action: "stop" }, { Cookie: "" })).status, 403);
    assert.equal((await post(s, { action: "stop" }, { "Content-Type": "text/plain" })).status, 403);
    const get = await fetch(`${base}/api/watcher`, { headers: { Cookie: s.cookie } });
    assert.notEqual(get.status, 200);
    assert.deepEqual(ran, []);
  });

  it("is not on a bot's own setup page", async () => {
    const s = await start("setup");
    assert.equal((await post(s, { action: "stop" })).status, 405);
    assert.deepEqual(ran, []);
  });
});

describe("the Config tab's watcher buttons", () => {
  function pageWith(watcher, onPost) {
    const posts = [];
    const status = {
      watcher,
      backends: [],
      selected: "t3",
      bots: [],
      claudeRemoteControl: false,
      mergeMethod: { method: "merge", set: false, methods: ["merge", "squash", "rebase"] },
      watcherControl: { install: { git: true, branch: "main", head: "a".repeat(40), originHead: "b".repeat(40), behind: 3, ahead: 0, fetchedAt: null }, ownWatcher: true, busy: null, last: null },
    };
    const page = fakePage({
      answer: (url, opts) => {
        if (opts?.method === "POST") {
          const body = JSON.parse(opts.body);
          posts.push([url, body]);
          return onPost(body);
        }
        if (url.startsWith("/api/threads")) return { ok: true, threads: [], total: 0, counts: { active: 0, settled: 0 }, facets: { bots: [], backends: [] } };
        return { ok: true, status };
      },
    });
    const dialog = page.el("confirm-dialog");
    dialog.showModal = () => { dialog.open = true; };
    dialog.close = () => { dialog.open = false; };
    return { page, posts, dialog };
  }

  it("running: Stop, Update and Check show, Start doesn't; the checkout's HEAD and the newer commits show", async () => {
    const { page } = pageWith({ running: true, pid: 4242 }, () => ({ ok: true }));
    runPage(page);
    await page.settle();
    assert.equal(page.el("watcher-controls").hidden, false);
    assert.deepEqual(["start", "stop", "update", "check"].map((k) => page.el(`watcher-${k}`).hidden), [true, false, false, false]);
    const panel = page.el("status-panel").innerHTML;
    assert.match(panel, /<dt>Watcher pid<\/dt><dd>4242<\/dd>/);
    assert.match(panel, /<dt>Installed<\/dt><dd><code title="a{40}">aaaaaaa<\/code> on main<\/dd>/);
    assert.match(panel, /<strong>3 newer commits<\/strong> on origin\/main/);
  });

  it("Stop asks first: Cancel posts nothing; OK posts it, the buttons are off meanwhile, and the result shows", async () => {
    let answer;
    const { page, posts, dialog } = pageWith({ running: true, pid: 4242 }, () => new Promise((res) => (answer = res)));
    runPage(page);
    await page.settle();
    page.el("watcher-stop").fire("click");
    assert.equal(dialog.open, true);
    assert.equal(page.el("confirm-title").textContent, "Stop the watcher?");
    page.el("confirm-cancel").fire("click");
    await page.settle();
    assert.deepEqual(posts, []);

    page.el("watcher-stop").fire("click");
    page.el("confirm-ok").fire("click");
    await page.settle();
    assert.deepEqual(posts, [["/api/watcher", { action: "stop" }]]);
    assert.equal(page.el("watcher-update").disabled, true, "off while it runs");
    assert.equal(page.el("watcher-result").textContent, "Stopping the watcher…");
    answer({ ok: true, action: "stop", state: "stopped", message: "Watcher stopped (pid 4242). Bots get no wakes until it runs again." });
    await page.settle();
    assert.equal(page.el("watcher-result").className, "test-result ok");
    assert.match(page.el("watcher-result").textContent, /^Watcher stopped \(pid 4242\)/);
    assert.equal(page.el("watcher-update").disabled, false);
  });

  it("stopped: Start shows and runs without asking; a refused Update shows why", async () => {
    const { page, posts, dialog } = pageWith({ running: false, pid: 4242, reason: "process-gone" }, (body) =>
      body.action === "update" ? { ok: true, action: "update", state: "refused", code: "sync-dirty", message: "Not updated: uncommitted changes", detail: "uncommitted changes (M package.json)" } : { ok: true, action: "start", state: "started", message: "Watcher started (pid 5151)" },
    );
    runPage(page);
    await page.settle();
    assert.deepEqual([page.el("watcher-start").hidden, page.el("watcher-stop").hidden], [false, true]);
    assert.doesNotMatch(page.el("status-panel").innerHTML, /Watcher pid/, "a stopped watcher's old pid isn't shown");
    page.el("watcher-start").fire("click");
    await page.settle();
    assert.ok(!dialog.open, "Start asks nothing");
    page.el("watcher-update").fire("click");
    assert.equal(page.el("confirm-title").textContent, "Update this install?");
    page.el("confirm-ok").fire("click");
    await page.settle();
    assert.deepEqual(posts.map((p) => p[1].action), ["start", "update"]);
    assert.equal(page.el("watcher-result").className, "test-result fail");
    assert.equal(page.el("watcher-result").textContent, "Not updated: uncommitted changes (uncommitted changes (M package.json))");
  });

  it("an update that moved the code says this page keeps its old code", () => {
    const said = watcherOutcome({ ok: true, action: "update", state: "updated", message: "Updated aaaaaaa → bbbbbbb; watcher restarted (pid 1 → 2)", from: "a", to: "b" });
    assert.equal(said.ok, true);
    assert.match(said.text, /This page keeps the code it started with until it closes\.$/);
  });
});
