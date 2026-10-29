// Over 400 lines: the setup page's status view, from gathering the status to the served page, against one set of injected watcher, config and backend fakes.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { createSetupServer, IDLE_MS } from "../lib/setup-ui/server.js";
import { createSetupActions } from "../lib/setup-ui/actions.js";
import { renderStatusPage, PAGE_JS } from "../lib/setup-ui/page.js";
import { WEBHOOK_URL, makeKey, fakeClock, cookiesFrom } from "./setup-ui-helpers.js";
import { BOT_ID, OTHER_BOT_ID } from "./fixtures.js";
import { pingServer } from "../lib/backend/t3/health.js";
import { t3Backend } from "../lib/backend/t3/backend.js";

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
 * The t3 backend's health check, against a fake T3 runtime file and fetch (its other groups left out:
 * the status view uses only the ping). `pings` collects the options each ping got.
 */
function t3With({ readServerRuntime = fakeRtInstalled, fetch = fakeFetchT3Up(200), pings = [] } = {}) {
  return {
    name: "t3",
    connect: async () => ({}),
    health: { ping: (_session, opts) => (pings.push(opts), pingServer(opts, { readServerRuntime, fetch })) },
  };
}

// ── gatherStatus unit tests ───────────────────────────────────────────────────

describe("gatherStatus", () => {
  let dir;
  beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), "gd-status-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function makeActions(opts = {}) {
    const deps = {
      configFile: path.join(dir, "notify.json"),
      watcherStatus: opts.watcherStatus ?? fakeWatcherStatus(),
      backend: opts.backend ?? t3With(opts),
      backendTimeoutMs: 500,
    };
    return createSetupActions({}, deps);
  }

  it("T3 reachable: returns { reachable: true, status }", async () => {
    const pings = [];
    const actions = makeActions({ fetch: fakeFetchT3Up(401), pings });
    const out = await actions.gatherStatus();
    assert.deepEqual(out.backend, { name: "t3", label: "T3", reachable: true, status: 401 });
    assert.deepEqual(pings, [{ timeoutMs: 500 }], "pinged once, with the page's timeout");
  });

  it("the t3 backend has the health check the page uses", () => {
    assert.equal(typeof t3Backend.health?.ping, "function");
  });

  it("a backend without a health check: shown as unsupported, by its name", async () => {
    const actions = makeActions({ backend: { name: "quiet", connect: async () => ({}) } });
    const out = await actions.gatherStatus();
    assert.deepEqual(out.backend, { name: "quiet", label: "quiet", reachable: false, error: "unsupported" });
  });

  it("a ping that throws: shown as unreachable, and the rest of the status still comes", async () => {
    const boom = { name: "flaky", connect: async () => ({}), health: { ping: async () => { throw new Error("socket hang up"); } } };
    const out = await makeActions({ backend: boom }).gatherStatus();
    assert.deepEqual(out.backend, { name: "flaky", label: "flaky", reachable: false, error: "unreachable" });
    assert.equal(out.watcher.running, true);
  });

  it("an unknown backend selected: says so instead of failing the page", async () => {
    const deps = { configFile: path.join(dir, "notify.json"), watcherStatus: fakeWatcherStatus(), env: { GROKBOT_DISPATCHER_BACKEND: "nope" } };
    const out = await createSetupActions({}, deps).gatherStatus();
    assert.equal(out.backend.reachable, false);
    assert.equal(out.backend.error, "unknown-backend");
  });

  it("T3 unreachable (connection refused): returns { reachable: false, error: 'unreachable' }", async () => {
    const actions = makeActions({ fetch: fakeFetchT3Down() });
    const out = await actions.gatherStatus();
    assert.equal(out.backend.reachable, false);
    assert.equal(out.backend.error, "unreachable");
  });

  it("T3 timeout: returns { reachable: false, error: 'timeout' }", async () => {
    const actions = makeActions({ fetch: fakeFetchT3Timeout() });
    const out = await actions.gatherStatus();
    assert.equal(out.backend.reachable, false);
    assert.equal(out.backend.error, "timeout");
  });

  it("T3 not installed: returns { reachable: false, error: 'not-installed' }", async () => {
    const actions = makeActions({ readServerRuntime: fakeRtNotInstalled });
    const out = await actions.gatherStatus();
    assert.equal(out.backend.reachable, false);
    assert.equal(out.backend.error, "not-installed");
  });

  it("T3 reachability fetch uses redirect:manual so a redirect response is not followed and is counted as reachable", async () => {
    let capturedOpts;
    const actions = makeActions({
      fetch: async (_url, opts) => { capturedOpts = opts; return { status: 200, ok: true }; },
    });
    await actions.gatherStatus();
    assert.equal(capturedOpts?.redirect, "manual", "fetch must include redirect:manual");
  });

  it("T3 redirect (opaque, status 0): classified as reachable", async () => {
    // With redirect:manual, a 302 response becomes an opaque redirect (status 0).
    // It must be treated as reachable because T3 did respond.
    const actions = makeActions({ fetch: fakeFetchT3Up(0) });
    const out = await actions.gatherStatus();
    assert.equal(out.backend.reachable, true);
    assert.equal(out.backend.status, 0);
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
      watcherStatus: opts.watcherStatus ?? fakeWatcherStatus(),
      backend: t3With(opts),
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
    assert.equal(data.status.backend.label, "T3");
    assert.ok(Array.isArray(data.status.bots));
    assert.equal(data.status.bots.length, 1);
    assert.equal(data.status.bots[0].bot, BOT_ID);
    // Key must never appear.
    assert.ok(!body.includes(secretPart), "key leaked in /api/status response");
    assert.ok(!body.includes("\"key\""), "raw key field in /api/status response");
  });

  it("/api/status with T3 down returns reachable: false", async () => {
    await startStatusServer({ fetch: fakeFetchT3Down() });
    const session = await login();
    const data = await (await fetch(`${base}/api/status`, { headers: { Cookie: session.cookie } })).json();
    assert.equal(data.ok, true);
    assert.equal(data.status.backend.reachable, false);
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

  it("status page renders the backend line (data-mode=status has a backend-info section)", () => {
    const html = renderStatusPage({ csrfCookie: "gd_csrf_1" });
    assert.match(html, /data-mode="status"/);
    assert.match(html, /T3 Code, Claude Code and Codex are supported/);
    assert.match(html, /id="status-view"/);
    assert.match(html, /id="setup-view"/);
    assert.ok(!/<script(?![^>]*\bsrc=)/.test(html), "no inline script");
  });

  it("status page: the new-bot row asks for the agent ID and name, checks the ID's shape, and bot rows show names", () => {
    const html = renderStatusPage({ csrfCookie: "gd_csrf_1" });
    assert.match(html, /id="new-bot-id"/);
    assert.match(html, /id="new-bot-name"/);
    assert.match(html, /id="name" name="name"/, "the setup form asks for the name too");
    assert.ok(PAGE_JS.includes("BOT_ID_RE.test(id)"), "the ID is checked before the form opens");
    assert.ok(PAGE_JS.includes("esc(b.name || b.bot)"), "a bot row shows its display name, else its ID");
    assert.ok(PAGE_JS.includes("esc(s.botName || s.bot)"), "a session row shows its bot's display name");
  });

  it("status page has no inline script or style", () => {
    const html = renderStatusPage({ csrfCookie: "gd_csrf_1" });
    assert.ok(!/<script(?![^>]*\bsrc=)/.test(html));
    assert.ok(!/<style|\sstyle=|\son[a-z]+=/i.test(html));
  });

  it("PAGE_JS: openSetup does not call initSetupMode (handlers registered once at bootstrap only)", () => {
    const openSetupMatch = PAGE_JS.match(/function openSetup\(botId, botName\)\s*\{([\s\S]*?)\n    \}/);
    assert.ok(openSetupMatch, "openSetup function found in PAGE_JS");
    assert.ok(!openSetupMatch[1].includes("initSetupMode"), "openSetup must not call initSetupMode");

    // The status-mode bootstrap branch must call initSetupMode before initStatusMode.
    const statusBranch = PAGE_JS.match(/if\s*\(mode\s*===\s*"status"\)\s*\{([\s\S]*?)\}\s*else/);
    assert.ok(statusBranch, "status bootstrap branch found in PAGE_JS");
    const branch = statusBranch[1];
    const setupPos = branch.indexOf("initSetupMode");
    const statusPos = branch.indexOf("initStatusMode");
    assert.ok(setupPos !== -1, "status branch calls initSetupMode");
    assert.ok(statusPos !== -1, "status branch calls initStatusMode");
    assert.ok(setupPos < statusPos, "initSetupMode called before initStatusMode in status branch");
  });

  it("PAGE_JS: openSetup increments testEpoch so in-flight test results from a previous bot are discarded", () => {
    // openSetup must increment testEpoch to invalidate any pending fetch callback.
    const openSetupMatch = PAGE_JS.match(/function openSetup\(botId, botName\)\s*\{([\s\S]*?)\n    \}/);
    assert.ok(openSetupMatch, "openSetup function found in PAGE_JS");
    assert.ok(openSetupMatch[1].includes("testEpoch"), "openSetup must reference testEpoch");

    // The test button handler must capture testEpoch at click time and check it before rendering.
    assert.ok(PAGE_JS.includes("var myEpoch = ++testEpoch"), "test handler captures testEpoch per click");
    assert.ok(PAGE_JS.includes("if (testEpoch !== myEpoch) return"), "test handler discards stale results");
  });
});
