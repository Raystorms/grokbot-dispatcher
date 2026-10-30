// Over 400 lines: the setup page's status view, from gathering the status to the served page, against one set of injected watcher, config and backend fakes.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { createSetupServer, IDLE_MS } from "../lib/setup-ui/server.js";
import { createSetupActions } from "../lib/setup-ui/actions.js";
import { renderStatusPage } from "../lib/setup-ui/page.js";
import { WEBHOOK_URL, makeKey, fakeClock, cookiesFrom } from "./setup-ui-helpers.js";
import { BOT_ID, OTHER_BOT_ID } from "./fixtures.js";
import { t3Status } from "../lib/backend/t3/health.js";
import { t3Backend } from "../lib/backend/t3/backend.js";
import { claudeBackend } from "../lib/backend/claude/backend.js";
import { codexBackend } from "../lib/backend/codex/backend.js";
import { backendStatuses, STATUS_TTL_MS } from "../lib/backend/status.js";
import { readSettings } from "../lib/state/settings.js";

/** Fake watcher status for injection. */
function fakeWatcherStatus(overrides = {}) {
  return () => ({
    running: true,
    pid: 1234,
    startedAt: "2026-10-01T09:00:00.000Z",
    heartbeatAgeSec: 5,
    stream: "connected",
    trackedThreads: 2,
    lastError: null,
    dryRun: false,
    tray: { running: false, pid: null, reason: "unknown" },
    ...overrides,
  });
}

/** Fake readServerRuntime: T3 is installed and listening on port 9000. */
function fakeRtInstalled() {
  return { port: 9000, baseUrl: "http://127.0.0.1:9000" };
}

/** Fake readServerRuntime: T3 is not installed (no server-runtime.json). */
function fakeRtNotInstalled() {
  throw new Error("Missing T3 server runtime (is T3 Code running?)");
}

/** Fake fetch that returns the given status, simulating T3 being reachable. */
function fakeFetchT3Up(status = 200) {
  return async () => ({ status, ok: status < 400 });
}

/** Fake fetch that throws a connection refused error (T3 not running). */
function fakeFetchT3Down() {
  return async () => {
    const e = new TypeError("fetch failed");
    e.cause = { code: "ECONNREFUSED" };
    throw e;
  };
}

/** Fake fetch that throws a TimeoutError. */
function fakeFetchT3Timeout() {
  return async () => {
    const e = Object.assign(new Error("timeout"), { name: "TimeoutError" });
    throw e;
  };
}

/**
 * A temp T3 install for t3Status: its user data folder (left out with `installed: false`) and, with `key`, the
 * shared key file holding a token-shaped value made at run time (never a real key).
 */
function t3Install(dir, { installed = true, key = false, damaged = false } = {}) {
  const userdataDir = path.join(dir, "t3-userdata");
  if (installed) mkdirSync(userdataDir, { recursive: true });
  const tokenPath = path.join(dir, "t3-shared.token");
  const token = `${randomBytes(12).toString("hex")}.${randomBytes(12).toString("hex")}`;
  if (key) writeFileSync(tokenPath, damaged ? "not a token\nINFO log line" : token);
  return { userdataDir, tokenPath, token };
}

/**
 * A t3 backend whose status runs t3Status against a temp install and a fake runtime file and fetch. `seen` collects
 * the options each check got and the key each request sent.
 */
function t3With({ dir, installed, key, damaged, readServerRuntime = fakeRtInstalled, fetch = fakeFetchT3Up(200), seen = { opts: [], keys: [] } } = {}) {
  const install = t3Install(dir, { installed, key, damaged });
  const spy = async (url, init = {}) => {
    const auth = init.headers?.authorization ?? init.headers?.Authorization;
    if (auth) seen.keys.push(auth);
    return fetch(url, init);
  };
  return {
    name: "t3",
    connect: async () => ({}),
    health: { status: (_session, opts) => (seen.opts.push(opts), t3Status(opts, { readServerRuntime, fetch: spy, userdataDir: install.userdataDir, tokenPath: install.tokenPath })) },
  };
}

/** A backend whose status is `answer` (or what `answer()` gives), counting its checks. */
function fixedBackend(name, answer, counter = { n: 0 }) {
  return { name, connect: async () => ({}), health: { status: async () => (counter.n++, typeof answer === "function" ? answer() : answer) } };
}

// ── t3Status, each backend's status, gatherStatus ─────────────────────────────

describe("t3Status: T3 Code's state", () => {
  let dir;
  beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), "gd-t3-status-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const statusOf = (opts) => t3With({ dir, ...opts }).health.status(null, { timeoutMs: 300 });

  it("not installed: no T3 user data folder", async () => {
    const out = await statusOf({ installed: false });
    assert.equal(out.state, "not-installed");
    assert.match(out.hint, /Install T3 Code/);
  });

  it("not running (no runtime file), not answering, or timing out: unreachable, with how to start it", async () => {
    assert.deepEqual(await statusOf({ readServerRuntime: fakeRtNotInstalled }), { label: "T3 Code", state: "unreachable", detail: "not running", hint: "Start T3 Code." });
    assert.equal((await statusOf({ fetch: fakeFetchT3Down() })).detail, "not answering");
    assert.equal((await statusOf({ fetch: fakeFetchT3Timeout() })).detail, "timed out");
  });

  it("answers, no key yet: ready (the next command makes one); any HTTP answer, a redirect too, counts as running", async () => {
    assert.equal((await statusOf({ fetch: fakeFetchT3Up(401) })).state, "ready");
    let opts;
    const out = await statusOf({ fetch: async (_u, o) => ((opts = o), { status: 0, ok: false }) });
    assert.equal(out.state, "ready");
    assert.equal(opts.redirect, "manual", "a redirect is not followed");
  });

  it("the key accepted: ready; refused: needs login (run auth); a damaged key file: needs login", async () => {
    const seen = { opts: [], keys: [] };
    assert.deepEqual(await t3With({ dir, key: true, seen }).health.status(null, { timeoutMs: 300 }), { label: "T3 Code", state: "ready" });
    assert.equal(seen.keys.length, 1, "the key went to T3 on this machine once");
    const refused = await statusOf({ key: true, fetch: fakeFetchT3Up(401) });
    assert.equal(refused.state, "needs-login");
    assert.match(refused.hint, /grokbot-dispatcher auth/);
    const damaged = await statusOf({ key: true, damaged: true });
    assert.equal(damaged.state, "needs-login");
    assert.match(damaged.detail, /damaged/);
  });

  it("never carries the key in what it returns", async () => {
    const install = t3Install(dir, { key: true });
    const out = await t3Status({ timeoutMs: 300 }, { readServerRuntime: fakeRtInstalled, fetch: fakeFetchT3Up(200), userdataDir: install.userdataDir, tokenPath: install.tokenPath });
    assert.ok(!JSON.stringify(out).includes(install.token));
  });
});

describe("backendStatuses: every backend, kept briefly", () => {
  it("checks each backend once per TTL: a page polling every 10 s starts no new check meanwhile", async () => {
    let t = 1_000_000;
    const counts = { a: { n: 0 }, b: { n: 0 } };
    const backends = [fixedBackend("a", { label: "A", state: "ready" }, counts.a), fixedBackend("b", { label: "B", state: "needs-login", hint: "Sign in." }, counts.b)];
    const deps = { backends, now: () => t };
    const first = await backendStatuses({}, deps);
    assert.deepEqual(first.map((b) => [b.backend, b.label, b.state, b.hint ?? null]), [["a", "A", "ready", null], ["b", "B", "needs-login", "Sign in."]]);
    t += 10_000;
    await backendStatuses({}, deps);
    assert.deepEqual([counts.a.n, counts.b.n], [1, 1], "kept");
    t += STATUS_TTL_MS;
    await backendStatuses({}, deps);
    assert.deepEqual([counts.a.n, counts.b.n], [2, 2], "checked again once the TTL is over");
    await backendStatuses({ maxAgeMs: 0 }, deps);
    assert.deepEqual([counts.a.n, counts.b.n], [3, 3], "maxAgeMs 0 (doctor) checks now");
  });

  it("checks at the same time share one run", async () => {
    const counter = { n: 0 };
    let release;
    const slow = fixedBackend("slow", () => new Promise((r) => (release = () => r({ label: "Slow", state: "ready" }))), counter);
    const both = Promise.all([backendStatuses({ maxAgeMs: 0 }, { backends: [slow] }), backendStatuses({ maxAgeMs: 0 }, { backends: [slow] })]);
    await new Promise((r) => setImmediate(r));
    release();
    const [x, y] = await both;
    assert.equal(counter.n, 1);
    assert.equal(x[0].state, "ready");
    assert.equal(y[0].state, "ready");
  });

  it("a check that throws, hangs past its timeout, answers no state or has none: unreachable, never a throw", async () => {
    const out = await backendStatuses({ maxAgeMs: 0, timeoutMs: 20 }, {
      backends: [
        { name: "boom", connect: async () => ({}), health: { status: async () => { throw new Error("socket hang up"); } } },
        fixedBackend("hang", () => new Promise(() => {})),
        fixedBackend("odd", { state: "fine" }),
        { name: "none", connect: async () => ({}) },
      ],
    });
    assert.deepEqual(out.map((b) => [b.backend, b.state]), [["boom", "unreachable"], ["hang", "unreachable"], ["odd", "unreachable"], ["none", "unreachable"]]);
    assert.equal(out[1].detail, "the check timed out");
  });

  it("Codex: ready (and how), needs login, not installed, unreachable; only its kind of login is kept", { skip: process.platform === "win32" }, async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-codex-status-"));
    const fake = (name, script) => {
      const bin = path.join(dir, name);
      writeFileSync(bin, `#!/bin/sh\n${script}\n`);
      chmodSync(bin, 0o755);
      return bin;
    };
    const before = process.env.GROKBOT_DISPATCHER_CODEX_BIN;
    const statusWith = async (bin, timeoutMs = 5_000) => {
      process.env.GROKBOT_DISPATCHER_CODEX_BIN = bin;
      return codexBackend.health.status(null, { timeoutMs });
    };
    try {
      // `codex login status` writes to stderr; an API key login names a masked key, never kept.
      assert.deepEqual(await statusWith(fake("chatgpt", `[ "$1 $2" = "login status" ] && echo "Logged in using ChatGPT" >&2`)), { label: "Codex", state: "ready", detail: "signed in (ChatGPT)" });
      const apiKey = await statusWith(fake("apikey", `echo "Logged in using an API key - sk-proj-***ABCD" >&2`));
      assert.deepEqual(apiKey, { label: "Codex", state: "ready", detail: "signed in (API key)" });
      assert.deepEqual(await statusWith(fake("out", `echo "Not logged in" >&2; exit 1`)), { label: "Codex", state: "needs-login", hint: "Run `codex login`." });
      assert.equal((await statusWith(path.join(dir, "missing"))).state, "not-installed");
      assert.equal((await statusWith(fake("broken", `echo "boom" >&2; exit 2`))).state, "unreachable");
      const slow = await statusWith(fake("slow", "exec sleep 5"), 200);
      assert.deepEqual([slow.state, slow.detail], ["unreachable", "`codex login status` timed out"]);
    } finally {
      if (before === undefined) delete process.env.GROKBOT_DISPATCHER_CODEX_BIN;
      else process.env.GROKBOT_DISPATCHER_CODEX_BIN = before;
    }
  });

  it("the built-in backends are T3, Claude Code and Codex, each with a status check", () => {
    for (const b of [t3Backend, claudeBackend, codexBackend]) assert.equal(typeof b.health?.status, "function", b.name);
  });
});

describe("gatherStatus", () => {
  let dir;
  beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), "gd-status-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function makeActions(opts = {}) {
    const deps = {
      configFile: path.join(dir, "notify.json"),
      settingsFile: path.join(dir, "settings.json"),
      watcherStatus: opts.watcherStatus ?? fakeWatcherStatus(),
      backends: opts.backends ?? [t3With({ dir, ...opts })],
      backendTimeoutMs: 500,
      ...(opts.env ? { env: opts.env } : {}),
    };
    return createSetupActions({}, deps);
  }

  it("every backend's state, label and hint, and the one a launch uses", async () => {
    const backends = [
      t3With({ dir }),
      fixedBackend("claude", { label: "Claude Code", state: "needs-login", hint: "Run `claude` and sign in (/login)." }),
      fixedBackend("codex", { label: "Codex", state: "not-installed", hint: "Install Codex." }),
    ];
    const out = await makeActions({ backends }).gatherStatus();
    assert.deepEqual(out.backends.map(({ checkedAt: _c, ...b }) => b), [
      { backend: "t3", label: "T3 Code", state: "ready", detail: "no API key yet: the next command makes one" },
      { backend: "claude", label: "Claude Code", state: "needs-login", hint: "Run `claude` and sign in (/login)." },
      { backend: "codex", label: "Codex", state: "not-installed", hint: "Install Codex." },
    ]);
    assert.equal(out.selected, "t3");
  });

  it("the check gets the page's timeout", async () => {
    const seen = { opts: [], keys: [] };
    await makeActions({ backends: [t3With({ dir, seen })] }).gatherStatus();
    assert.deepEqual(seen.opts, [{ timeoutMs: 500 }]);
  });

  it("an unknown backend selected: `selected` is null instead of failing the page", async () => {
    const out = await makeActions({ env: { GROKBOT_DISPATCHER_BACKEND: "nope" } }).gatherStatus();
    assert.equal(out.selected, null);
    assert.equal(out.backends.length, 1);
  });

  it("the merge method: the default (a merge commit) until one is set, then that one", async () => {
    const actions = makeActions();
    assert.deepEqual((await actions.gatherStatus()).mergeMethod, { method: "merge", set: false, methods: ["merge", "squash", "rebase"] });
    assert.deepEqual(actions.setMergeMethod({ method: "squash" }), { method: "squash", set: true });
    assert.deepEqual((await actions.gatherStatus()).mergeMethod, { method: "squash", set: true, methods: ["merge", "squash", "rebase"] });
    assert.throws(() => actions.setMergeMethod({ method: "octopus" }), /merge, squash, rebase/);
    assert.deepEqual(actions.setMergeMethod({ method: null }), { method: "merge", set: false });
    assert.deepEqual(readSettings(path.join(dir, "settings.json")), {}, "back to the default: the key is gone");
  });

  it("no bots: returns empty bots array", async () => {
    const actions = makeActions();
    const out = await actions.gatherStatus();
    assert.deepEqual(out.bots, []);
  });

  it("configured bots: returns each one's ID, display name and connector info, without key", async () => {
    const key = makeKey();
    writeFileSync(path.join(dir, "notify.json"), JSON.stringify({
      bots: {
        [BOT_ID]: { url: WEBHOOK_URL, key, header: "Authorization" },
        [OTHER_BOT_ID]: { url: WEBHOOK_URL, key, header: "Authorization" },
      },
    }));
    // Names sit next to notify.json; the second bot has none (the page shows its ID).
    writeFileSync(path.join(dir, "bots.json"), JSON.stringify({ bots: { [BOT_ID]: { name: "CoreBot" } } }));
    const actions = makeActions();
    const out = await actions.gatherStatus();
    assert.equal(out.bots.length, 2);
    assert.deepEqual(out.bots.map((x) => [x.bot, x.name]), [[BOT_ID, "CoreBot"], [OTHER_BOT_ID, null]]);
    const b = out.bots[0];
    assert.equal(b.bot, BOT_ID);
    assert.equal(b.connector, "grokbot");
    assert.equal(b.urlHost, "hooks.example.com");
    assert.equal(b.keySet, true);
    // Secret value must not appear; keySet (a boolean) is fine.
    const text = JSON.stringify(out);
    assert.ok(!text.includes(key.split(" ")[1]), "secret leaked in gatherStatus output");
    assert.ok(!text.includes(key), "full key string leaked in gatherStatus output");
  });

  it("unknown connector entry is shown with its error text, no secret", async () => {
    writeFileSync(path.join(dir, "notify.json"), JSON.stringify({
      bots: {
        BrokenBot: { type: "unknown-connector", url: WEBHOOK_URL, key: makeKey() },
      },
    }));
    const actions = makeActions();
    const out = await actions.gatherStatus();
    assert.equal(out.bots.length, 1);
    const b = out.bots[0];
    assert.equal(b.bot, "BrokenBot");
    assert.equal(b.connector, "unknown-connector");
    assert.ok(typeof b.error === "string" && b.error.includes("unknown connector type"));
    // Key values must not leak even for an unknown connector (no raw key field).
    // Raw read on purpose: the reader drops an unknown connector's key, and this needs the key the test wrote.
    const unknownConnKey = JSON.parse(readFileSync(path.join(dir, "notify.json"), "utf8")).bots.BrokenBot.key;
    assert.ok(!JSON.stringify(out).includes(unknownConnKey.split(" ")[1]));
  });

  it("watcher state is reflected in the result", async () => {
    const actions = makeActions({ watcherStatus: fakeWatcherStatus({ running: false, reason: "process-gone" }) });
    const out = await actions.gatherStatus();
    assert.equal(out.watcher.running, false);
    assert.equal(out.watcher.reason, "process-gone");
  });

  it("status result never contains the webhook key or auth header value", async () => {
    const key = makeKey();
    const secretPart = key.split(" ")[1];
    writeFileSync(path.join(dir, "notify.json"), JSON.stringify({
      bots: {
        ScribeBot: { url: WEBHOOK_URL, key, header: "Authorization" },
        KitBot: { url: WEBHOOK_URL, key: `Bearer different${randomBytes(16).toString("hex")}`, header: "Authorization" },
      },
    }));
    const actions = makeActions();
    const out = await actions.gatherStatus();
    const text = JSON.stringify(out);
    assert.ok(!text.includes(secretPart), "key leaked in gatherStatus output");
  });
});

// ── Status mode server tests ──────────────────────────────────────────────────

describe("status mode server", () => {
  let dir;
  let clock;
  let srv;
  let info;
  let logs;
  let base;

  /** Start a server in status mode (no bot). `opts.gatherResult` is what gatherStatus returns. */
  async function startStatusServer(opts = {}) {
    clock = fakeClock();
    logs = [];
    const deps = {
      configFile: path.join(dir, "notify.json"),
      secureSecretFile: () => {},
      settingsFile: path.join(dir, "settings.json"),
      watcherStatus: opts.watcherStatus ?? fakeWatcherStatus(),
      backends: [t3With({ dir, ...opts })],
      backendTimeoutMs: 100,
    };
    const actions = createSetupActions({}, deps);
    srv = createSetupServer(
      {
        bot: null,
        mode: "status",
        actions,
        log: (event, fields) => logs.push({ event, ...fields }),
        ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
      },
      { now: clock.now, timers: clock.timers },
    );
    info = await srv.start();
    base = `http://127.0.0.1:${info.port}`;
  }

  async function login() {
    const res = await fetch(info.url, { redirect: "manual" });
    assert.equal(res.status, 200);
    const cookies = cookiesFrom(res);
    const csrf = cookies.find((c) => c.startsWith("gd_csrf_")).split("=")[1];
    return { cookie: cookies.join("; "), csrf };
  }

  beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), "gd-status-srv-")); });
  afterEach(async () => {
    await srv?.close("test-end");
    srv = null;
    rmSync(dir, { recursive: true, force: true });
  });

  it("/ returns the status page (data-mode=status)", async () => {
    await startStatusServer();
    const session = await login();
    const res = await fetch(`${base}/`, { headers: { Cookie: session.cookie } });
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /data-mode="status"/);
    assert.match(html, /id="status-view"/);
    assert.match(html, /id="setup-view"/);
    assert.match(html, /T3 Code, Claude Code and Codex are supported/);
  });

  it("/api/status requires a session; without one it refuses", async () => {
    await startStatusServer();
    const res = await fetch(`${base}/api/status`);
    assert.equal(res.status, 403);
  });

  it("/api/status returns watcher, backend, bots without key", async () => {
    const key = makeKey();
    const secretPart = key.split(" ")[1];
    await startStatusServer();
    writeFileSync(path.join(dir, "notify.json"), JSON.stringify({
      bots: { [BOT_ID]: { url: WEBHOOK_URL, key, header: "Authorization" } },
    }));
    const session = await login();
    const res = await fetch(`${base}/api/status`, { headers: { Cookie: session.cookie } });
    assert.equal(res.status, 200);
    const body = await res.text();
    const data = JSON.parse(body);
    assert.equal(data.ok, true);
    assert.ok(data.status);
    assert.ok(typeof data.status.watcher === "object");
    assert.deepEqual(data.status.backends.map((b) => [b.label, b.state]), [["T3 Code", "ready"]]);
    assert.ok(Array.isArray(data.status.bots));
    assert.equal(data.status.bots.length, 1);
    assert.equal(data.status.bots[0].bot, BOT_ID);
    // Key must never appear.
    assert.ok(!body.includes(secretPart), "key leaked in /api/status response");
    assert.ok(!body.includes("\"key\""), "raw key field in /api/status response");
  });

  it("/api/status with T3 down says unreachable, with how to fix it", async () => {
    await startStatusServer({ fetch: fakeFetchT3Down() });
    const session = await login();
    const data = await (await fetch(`${base}/api/status`, { headers: { Cookie: session.cookie } })).json();
    assert.equal(data.ok, true);
    assert.equal(data.status.backends[0].state, "unreachable");
    assert.match(data.status.backends[0].hint, /Start T3 Code/);
  });

  it("/api/status with no bots configured returns empty bots array", async () => {
    await startStatusServer();
    const session = await login();
    const data = await (await fetch(`${base}/api/status`, { headers: { Cookie: session.cookie } })).json();
    assert.deepEqual(data.status.bots, []);
  });

  it("/api/status with unknown connector shows error text without key", async () => {
    await startStatusServer();
    const key = makeKey();
    const secretPart = key.split(" ")[1];
    writeFileSync(path.join(dir, "notify.json"), JSON.stringify({
      bots: { TestBot: { type: "unknown-xyz", url: WEBHOOK_URL, key } },
    }));
    const session = await login();
    const body = await (await fetch(`${base}/api/status`, { headers: { Cookie: session.cookie } })).text();
    const data = JSON.parse(body);
    assert.equal(data.status.bots[0].connector, "unknown-xyz");
    assert.ok(data.status.bots[0].error.includes("unknown connector type"));
    assert.ok(!body.includes(secretPart), "key leaked in unknown connector status");
  });

  it("polling /api/status keeps the idle timer alive (touch is called)", async () => {
    await startStatusServer();
    const session = await login();
    // Advance to near idle timeout; each status poll should reset the timer.
    clock.advance(IDLE_MS - 1000);
    await fetch(`${base}/api/status`, { headers: { Cookie: session.cookie } });
    clock.advance(IDLE_MS - 1000);
    let reason = null;
    srv.closed.then((r) => (reason = r));
    await new Promise((r) => setImmediate(r));
    assert.equal(reason, null, "server should still be running after poll reset the idle timer");
    clock.advance(1000);
    assert.equal(await srv.closed, "idle");
  });

  it("absolute timeout fires even while polling keeps the idle timer alive", async () => {
    const timeoutMs = 5 * 60_000;
    await startStatusServer({ timeoutMs });
    const session = await login();
    // Keep polling to reset idle, but the absolute timeout should still fire.
    for (let i = 0; i < 4; i++) {
      clock.advance(60_000);
      await fetch(`${base}/api/status`, { headers: { Cookie: session.cookie } });
    }
    clock.advance(60_000);
    assert.equal(await srv.closed, "timeout");
  });

  it("bot picker: save from status mode with bot name in body uses same auth checks as setup mode", async () => {
    await startStatusServer();
    const session = await login();
    const key = makeKey();

    // A correctly authenticated save with the bot's ID and name in the body should work.
    const ok = await fetch(`${base}/api/save`, {
      method: "POST",
      headers: {
        Origin: base,
        "Content-Type": "application/json",
        Cookie: session.cookie,
        "X-CSRF-Token": session.csrf,
      },
      body: JSON.stringify({ bot: BOT_ID, name: "GuideBot", url: WEBHOOK_URL, key }),
    });
    assert.equal((await ok.json()).ok, true);

    // Missing Origin should be rejected.
    const noOrigin = await fetch(`${base}/api/save`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: session.cookie, "X-CSRF-Token": session.csrf },
      body: JSON.stringify({ bot: BOT_ID, name: "GuideBot", url: WEBHOOK_URL, key }),
    });
    assert.equal(noOrigin.status, 403);

    // Missing CSRF should be rejected.
    const noCsrf = await fetch(`${base}/api/save`, {
      method: "POST",
      headers: { Origin: base, "Content-Type": "application/json", Cookie: session.cookie },
      body: JSON.stringify({ bot: BOT_ID, name: "GuideBot", url: WEBHOOK_URL, key }),
    });
    assert.equal(noCsrf.status, 403);
  });

  /** A POST to the status page's server with the session's cookie and CSRF token (`csrf: false`: without the token). */
  async function post(session, route, body, { csrf = true } = {}) {
    const res = await fetch(`${base}${route}`, {
      method: "POST",
      headers: { Origin: base, "Content-Type": "application/json", Cookie: session.cookie, ...(csrf ? { "X-CSRF-Token": session.csrf } : {}) },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  }

  it("POST /api/merge-method saves the method (or the default again) and /api/status reports it", async () => {
    await startStatusServer();
    const session = await login();
    assert.deepEqual((await post(session, "/api/merge-method", { method: "rebase" })).body, { ok: true, method: "rebase", set: true });
    const data = await (await fetch(`${base}/api/status`, { headers: { Cookie: session.cookie } })).json();
    assert.deepEqual(data.status.mergeMethod, { method: "rebase", set: true, methods: ["merge", "squash", "rebase"] });
    const bad = await post(session, "/api/merge-method", { method: "octopus" });
    assert.deepEqual([bad.status, bad.body.ok], [400, false]);
    assert.match(bad.body.error, /merge, squash, rebase/);
    assert.equal((await post(session, "/api/merge-method", { method: "squash" }, { csrf: false })).status, 403, "the CSRF token is checked");
    assert.deepEqual((await post(session, "/api/merge-method", { method: null })).body, { ok: true, method: "merge", set: false });
    assert.ok(logs.some((l) => l.event === "setup-ui-merge-method" && l.method === "merge"));
  });

  it("POST /api/thread-action runs the action with each thread's result, behind the same checks as every POST", async () => {
    const seen = [];
    clock = fakeClock();
    logs = [];
    const deps = {
      configFile: path.join(dir, "notify.json"),
      settingsFile: path.join(dir, "settings.json"),
      watcherStatus: fakeWatcherStatus(),
      backends: [t3With({ dir })],
    };
    const actions = createSetupActions({}, deps);
    actions.threadAction = async (input) => (seen.push(input), { action: input.action, results: input.threadIds.map((threadId) => ({ threadId, ok: threadId !== "th_bad", ...(threadId === "th_bad" ? { error: "no" } : {}) })), done: 1, failed: 1 });
    srv = createSetupServer({ bot: null, mode: "status", actions, log: (event, fields) => logs.push({ event, ...fields }) }, { now: clock.now, timers: clock.timers });
    info = await srv.start();
    base = `http://127.0.0.1:${info.port}`;
    const session = await login();
    const ok = await post(session, "/api/thread-action", { action: "settle", threadIds: ["th_1", "th_bad"] });
    assert.deepEqual(ok, { status: 200, body: { ok: true, action: "settle", results: [{ threadId: "th_1", ok: true }, { threadId: "th_bad", ok: false, error: "no" }], done: 1, failed: 1 } });
    assert.deepEqual(seen, [{ action: "settle", threadIds: ["th_1", "th_bad"] }]);
    assert.ok(logs.some((l) => l.event === "setup-ui-thread-action" && l.action === "settle" && l.done === 1 && l.failed === 1));
    // 200 thread ids fit (a body over the other routes' 16 KB).
    const many = Array.from({ length: 200 }, (_, i) => `thread:project:${"p".repeat(36)}:${String(i).padStart(36, "0")}`);
    assert.ok(JSON.stringify({ action: "settle", threadIds: many }).length > 16 * 1024);
    assert.equal((await post(session, "/api/thread-action", { action: "settle", threadIds: many })).status, 200);
    assert.equal((await post(session, "/api/thread-action", { action: "settle", threadIds: ["th_1"] }, { csrf: false })).status, 403);
    assert.equal((await post(session, "/api/thread-action", "[1]")).status, 400);
    const noOrigin = await fetch(`${base}/api/thread-action`, { method: "POST", headers: { "Content-Type": "application/json", Cookie: session.cookie, "X-CSRF-Token": session.csrf }, body: "{}" });
    assert.equal(noOrigin.status, 403);
    assert.equal(seen.length, 2, "nothing refused reached the action");
  });

  it("a bot's setup page has no thread actions and no merge method", async () => {
    clock = fakeClock();
    const actions = createSetupActions({ bot: BOT_ID }, { configFile: path.join(dir, "notify.json"), settingsFile: path.join(dir, "settings.json"), backends: [] });
    let called = 0;
    actions.threadAction = async () => (called++, { results: [] });
    srv = createSetupServer({ bot: BOT_ID, mode: "setup", actions, log: () => {} }, { now: clock.now, timers: clock.timers });
    info = await srv.start();
    base = `http://127.0.0.1:${info.port}`;
    const session = await login();
    assert.equal((await post(session, "/api/thread-action", { action: "settle", threadIds: ["th_1"] })).status, 405, "no such route there");
    assert.equal((await post(session, "/api/merge-method", { method: "squash" })).status, 405);
    assert.equal(called, 0);
  });

  it("status page: three tabs, the Config tab holding the status, the bots, Remote Control and the backend line", () => {
    const html = renderStatusPage({ csrfCookie: "gd_csrf_1" });
    assert.match(html, /data-mode="status"/);
    for (const tab of ["active", "settled", "config"]) assert.match(html, new RegExp(`id="tab-${tab}"[^>]*role="tab"`));
    assert.match(html, /><span>Active<span class="tab-long"> Sessions<\/span><\/span> /);
    assert.match(html, /><span>Settled<span class="tab-long"> Sessions<\/span><\/span> /);
    const config = html.slice(html.indexOf('id="panel-config"'));
    for (const id of ["status-panel", "status-bots", "new-bot-id", "new-bot-name", "remote-control-toggle", "merge-method", "setup-view", "back-btn"]) {
      assert.match(config, new RegExp(`id="${id}"`), `${id} is in the Config tab`);
    }
    assert.match(config, /T3 Code, Claude Code and Codex are supported/);
    assert.match(config, /id="name" name="name"/, "the setup form asks for the name too");
    assert.ok(!/<script(?![^>]*\bsrc=)/.test(html), "no inline script");
    assert.ok(!/<style|\sstyle=|\son[a-z]+=/i.test(html), "no inline style or event handler");
  });
});
