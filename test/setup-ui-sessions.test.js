// The setup page's Remote Control toggle (Config tab): gatherStatus carrying the setting, the toggle action and its
// POST route, and that the toggle changes settings.json without touching the webhook config.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createSetupServer } from "../lib/setup-ui/server.js";
import { createSetupActions } from "../lib/setup-ui/actions.js";
import { fakeClock, cookiesFrom } from "./setup-ui-helpers.js";
import { readSettings } from "../lib/state/settings.js";

/** Fake watcher status, just enough for gatherStatus to run. */
const fakeWatcherStatus = () => () => ({ running: true, pid: 1, startedAt: "2026-10-01T09:00:00.000Z", trackedThreads: 0, lastError: null, dryRun: false, tray: { running: false, pid: null, reason: "unknown" } });

/** A backend whose health check never fails, for tests that don't care about it. */
const quietBackend = { name: "t3", connect: async () => ({}), health: { status: async () => ({ label: "T3 Code", state: "ready" }) } };

describe("gatherStatus: the Remote Control setting", () => {
  let dir;
  beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), "gd-status-sessions-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function makeActions() {
    const deps = {
      configFile: path.join(dir, "notify.json"),
      settingsFile: path.join(dir, "settings.json"),
      watcherStatus: fakeWatcherStatus(),
      backends: [quietBackend],
      backendTimeoutMs: 500,
    };
    return createSetupActions({}, deps);
  }

  it("has no thread list: the tabs read GET /api/threads, so a status poll asks no backend for its threads", async () => {
    const out = await makeActions().gatherStatus();
    assert.deepEqual(Object.keys(out).sort(), ["backends", "bots", "claudeRemoteControl", "mergeMethod", "selected", "watcher", "watcherControl"]);
  });

  it("claudeRemoteControl reflects settings.json, off by default", async () => {
    const actions = makeActions();
    assert.equal((await actions.gatherStatus()).claudeRemoteControl, false);
  });

  it("setRemoteControl turns the setting on and off, and gatherStatus sees it", async () => {
    const actions = makeActions();
    assert.deepEqual(await actions.setRemoteControl({ on: true }), { enabled: true });
    assert.equal((await actions.gatherStatus()).claudeRemoteControl, true);
    assert.deepEqual(readSettings(path.join(dir, "settings.json")), { claude: { remoteControl: true } });

    assert.deepEqual(await actions.setRemoteControl({ on: false }), { enabled: false });
    assert.equal((await actions.gatherStatus()).claudeRemoteControl, false);
  });
});

describe("POST /api/remote-control", () => {
  let dir;
  let clock;
  let srv;
  let info;
  let base;

  async function startStatusServer({ mode = "status", bot = null } = {}) {
    clock = fakeClock();
    const deps = {
      configFile: path.join(dir, "notify.json"),
      settingsFile: path.join(dir, "settings.json"),
      secureSecretFile: () => {},
      watcherStatus: fakeWatcherStatus(),
      backends: [quietBackend],
      backendTimeoutMs: 100,
    };
    const actions = createSetupActions({ bot }, deps);
    srv = createSetupServer({ bot, mode, actions, log: () => {} }, { now: clock.now, timers: clock.timers });
    info = await srv.start();
    base = `http://127.0.0.1:${info.port}`;
  }

  async function login() {
    const res = await fetch(info.url, { redirect: "manual" });
    const cookies = cookiesFrom(res);
    const csrf = cookies.find((c) => c.startsWith("gd_csrf_")).split("=")[1];
    return { cookie: cookies.join("; "), csrf };
  }

  beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), "gd-status-rc-")); });
  afterEach(async () => {
    await srv?.close("test-end");
    srv = null;
    rmSync(dir, { recursive: true, force: true });
  });

  it("turns Remote Control on, and GET /api/status then reports it", async () => {
    await startStatusServer();
    const session = await login();
    const res = await fetch(`${base}/api/remote-control`, {
      method: "POST",
      headers: { Origin: base, "Content-Type": "application/json", Cookie: session.cookie, "X-CSRF-Token": session.csrf },
      body: JSON.stringify({ on: true }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, enabled: true });

    const status = await (await fetch(`${base}/api/status`, { headers: { Cookie: session.cookie } })).json();
    assert.equal(status.status.claudeRemoteControl, true);
  });

  it("missing Origin: refused", async () => {
    await startStatusServer();
    const session = await login();
    const res = await fetch(`${base}/api/remote-control`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: session.cookie, "X-CSRF-Token": session.csrf },
      body: JSON.stringify({ on: true }),
    });
    assert.equal(res.status, 403);
    assert.equal(readSettings(path.join(dir, "settings.json")).claude, undefined);
  });

  it("missing CSRF token: refused", async () => {
    await startStatusServer();
    const session = await login();
    const res = await fetch(`${base}/api/remote-control`, {
      method: "POST",
      headers: { Origin: base, "Content-Type": "application/json", Cookie: session.cookie },
      body: JSON.stringify({ on: true }),
    });
    assert.equal(res.status, 403);
  });

  it("no session: refused", async () => {
    await startStatusServer();
    const res = await fetch(`${base}/api/remote-control`, {
      method: "POST",
      headers: { Origin: base, "Content-Type": "application/json" },
      body: JSON.stringify({ on: true }),
    });
    assert.equal(res.status, 403);
  });

  it("a bot's setup page (not the status page): refused, nothing changed", async () => {
    await startStatusServer({ mode: "setup", bot: "CoreBot" });
    const session = await login();
    const res = await fetch(`${base}/api/remote-control`, {
      method: "POST",
      headers: { Origin: base, "Content-Type": "application/json", Cookie: session.cookie, "X-CSRF-Token": session.csrf },
      body: JSON.stringify({ on: true }),
    });
    assert.equal(res.status, 405);
    assert.equal(readSettings(path.join(dir, "settings.json")).claude, undefined);
  });

  it("not JSON: 400, nothing changed", async () => {
    await startStatusServer();
    const session = await login();
    const res = await fetch(`${base}/api/remote-control`, {
      method: "POST",
      headers: { Origin: base, "Content-Type": "application/json", Cookie: session.cookie, "X-CSRF-Token": session.csrf },
      body: "not json",
    });
    assert.equal(res.status, 400);
  });
});
