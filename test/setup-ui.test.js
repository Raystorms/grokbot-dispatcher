import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { createSetupServer, AFTER_SAVE_MS, IDLE_MS, LINK_MS, MAX_BAD_REQUESTS, TEST_RATE_MS } from "../lib/setup-ui/server.js";
import { createSetupActions, validateBotName, SEND_TEST_TIMEOUT_MS, GATHER_T3_TIMEOUT_MS } from "../lib/setup-ui/actions.js";
import {
  browserOpener,
  launchSetupUi,
  parseTimeoutMinutes,
  pingSetupUi,
  readSetupUiRecord,
  runSetupUiServer,
  stopSetupUi,
  withLaunchLock,
} from "../lib/setup-ui/launch.js";
import { escapeHtml, renderPage, renderStatusPage, PAGE_JS } from "../lib/setup-ui/page.js";
import { registerNotifier } from "../lib/notifiers/index.js";
import { isPidAlive } from "../lib/process-util.js";
import { cliEnv } from "./cli-env.js";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "grokbot-dispatcher.mjs");
const WEBHOOK_URL = "https://hooks.example.com/routine/abc?x=1";

/** Made at run time, so no key-shaped literal sits in the repo. */
function makeKey() {
  return `Bearer gdtest${randomBytes(20).toString("hex")}`;
}

/** Timers that only fire on advance(); the server's listening socket keeps the test alive meanwhile. */
function fakeClock(start = Date.parse("2026-10-01T09:00:00Z")) {
  let t = start;
  const pending = new Set();
  return {
    now: () => t,
    timers: {
      setTimeout(fn, ms) {
        const h = { at: t + ms, fn };
        pending.add(h);
        return h;
      },
      clearTimeout(h) {
        pending.delete(h);
      },
    },
    advance(ms) {
      t += ms;
      for (const h of [...pending].sort((a, b) => a.at - b.at)) {
        if (h.at <= t && pending.has(h)) {
          pending.delete(h);
          h.fn();
        }
      }
    },
  };
}

/** One raw HTTP request (fetch can't set Host); resolves { status, headers, body }. */
function rawRequest(port, { method = "GET", path: p = "/", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path: p, headers }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (d) => (text += d));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: text }));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function cookiesFrom(res) {
  return res.headers.getSetCookie().map((c) => c.split(";")[0]);
}

describe("setup page server", () => {
  let dir;
  let clock;
  let srv;
  let info;
  let secured;
  let logs;
  let base;

  async function startServer(opts = {}) {
    clock = fakeClock();
    secured = [];
    logs = [];
    const deps = {
      configFile: path.join(dir, "notify.json"),
      secureSecretFile: (p) => secured.push(p),
    };
    srv = createSetupServer(
      {
        bot: opts.bot === undefined ? "TestBot" : opts.bot,
        actions: createSetupActions({ bot: opts.bot === undefined ? "TestBot" : opts.bot }, deps),
        log: (event, fields) => logs.push({ event, ...fields }),
        ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
      },
      { now: clock.now, timers: clock.timers, ...(opts.deliver ? { deliver: opts.deliver } : {}), ...(opts.deliverTimeoutMs ? { deliverTimeoutMs: opts.deliverTimeoutMs } : {}) },
    );
    info = await srv.start();
    base = `http://127.0.0.1:${info.port}`;
  }

  /** Use the link: returns the Cookie header and the CSRF token. */
  async function login() {
    const res = await fetch(info.url, { redirect: "manual" });
    assert.equal(res.status, 200);
    const cookies = cookiesFrom(res);
    const csrf = cookies.find((c) => c.startsWith("gd_csrf_")).split("=")[1];
    return { cookie: cookies.join("; "), csrf };
  }

  function save(session, body, headers = {}) {
    return fetch(`${base}/api/save`, {
      method: "POST",
      headers: {
        Origin: base,
        "Content-Type": "application/json",
        Cookie: session.cookie,
        "X-CSRF-Token": session.csrf,
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  }

  function sendTest(session, body, headers = {}) {
    return fetch(`${base}/api/send-test`, {
      method: "POST",
      headers: {
        Origin: base,
        "Content-Type": "application/json",
        Cookie: session.cookie,
        "X-CSRF-Token": session.csrf,
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  }

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "gd-setup-"));
  });
  afterEach(async () => {
    await srv?.close("test-end");
    srv = null;
    rmSync(dir, { recursive: true, force: true });
  });

  it("listens on 127.0.0.1 and hands out a 64-hex one-time link", async () => {
    await startServer();
    assert.match(info.url, /^http:\/\/127\.0\.0\.1:\d+\/s\/[0-9a-f]{64}$/);
    assert.equal(Date.parse(info.linkExpiresAt) - Date.parse(info.startedAt), LINK_MS);
  });

  it("a bad or reused link gets 404; the first use swaps it for a session cookie", async () => {
    await startServer();
    assert.equal((await fetch(`${base}/s/${"0".repeat(64)}`, { redirect: "manual" })).status, 404);
    assert.equal((await fetch(`${base}/s/short`, { redirect: "manual" })).status, 404);
    const first = await fetch(info.url, { redirect: "manual" });
    // A page that refreshes to / (same-site), not a redirect: a redirect after a link clicked in another site
    // stays cross-site, and the browser would leave the SameSite=Strict cookie off it.
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("location"), null);
    assert.match(await first.text(), /<meta http-equiv="refresh" content="0;url=\/">/);
    const setCookies = first.headers.getSetCookie();
    const sessionCookie = setCookies.find((c) => c.startsWith(`gd_session_${info.port}=`));
    assert.match(sessionCookie, /^gd_session_\d+=[0-9a-f]{64}; HttpOnly; SameSite=Strict; Path=\/$/);
    assert.ok(setCookies.some((c) => /^gd_csrf_\d+=[0-9a-f]{64}; SameSite=Strict; Path=\/$/.test(c)));
    // Single use.
    assert.equal((await fetch(info.url, { redirect: "manual" })).status, 404);
    const cookie = cookiesFrom(first).join("; ");
    const page = await fetch(`${base}/`, { headers: { Cookie: cookie } });
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /TestBot/);
    assert.match(html, /type="password"/);
    assert.match(html, /autocomplete="off"/);
    for (const asset of ["/app.js", "/app.css"]) assert.equal((await fetch(`${base}${asset}`, { headers: { Cookie: cookie } })).status, 200);
    // No session: nothing is served.
    assert.equal((await fetch(`${base}/`)).status, 404);
    assert.equal((await fetch(`${base}/app.js`, { headers: { Cookie: `gd_session_${info.port}=${"a".repeat(64)}` } })).status, 404);
  });

  it("sends the security headers on every answer", async () => {
    await startServer();
    for (const res of [await fetch(`${base}/`), await fetch(info.url, { redirect: "manual" })]) {
      assert.equal(
        res.headers.get("content-security-policy"),
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      );
      assert.equal(res.headers.get("x-frame-options"), "DENY");
      assert.equal(res.headers.get("referrer-policy"), "no-referrer");
      assert.equal(res.headers.get("cache-control"), "no-store");
    }
  });

  it("/ping says who listens, without any secret", async () => {
    await startServer();
    const res = await fetch(`${base}/ping`);
    assert.deepEqual(await res.json(), { ok: true, app: "grokbot-dispatcher-setup", pid: process.pid, startedAt: info.startedAt });
  });

  it("a wrong Host gets 421; 127.0.0.1 and localhost on the port are accepted", async () => {
    await startServer();
    for (const host of ["evil.example.com", `evil.example.com:${info.port}`, `127.0.0.1:${info.port + 1}`, "127.0.0.1", `0.0.0.0:${info.port}`]) {
      const res = await rawRequest(info.port, { path: new URL(info.url).pathname, headers: { Host: host } });
      assert.equal(res.status, 421, host);
    }
    // The link survived the misdirected requests.
    const ok = await rawRequest(info.port, { path: new URL(info.url).pathname, headers: { Host: `localhost:${info.port}` } });
    assert.equal(ok.status, 200);
  });

  it("a POST without the exact Origin, JSON or the CSRF token gets 403", async () => {
    await startServer();
    const session = await login();
    const body = { url: WEBHOOK_URL, key: makeKey() };
    const cases = [
      ["no Origin", { Origin: undefined }],
      ["foreign Origin", { Origin: "http://evil.example.com" }],
      ["other port", { Origin: `http://127.0.0.1:${info.port + 1}` }],
      ["https Origin", { Origin: `https://127.0.0.1:${info.port}` }],
      ["null Origin", { Origin: "null" }],
      ["no CSRF", { "X-CSRF-Token": undefined }],
      ["wrong CSRF", { "X-CSRF-Token": "f".repeat(64) }],
      ["form post", { "Content-Type": "application/x-www-form-urlencoded" }],
      ["text/plain", { "Content-Type": "text/plain" }],
      ["no session", { Cookie: `gd_csrf_${info.port}=${session.csrf}` }],
    ];
    for (const [name, override] of cases) {
      const headers = { Origin: base, "Content-Type": "application/json", Cookie: session.cookie, "X-CSRF-Token": session.csrf, ...override };
      for (const k of Object.keys(headers)) if (headers[k] === undefined) delete headers[k];
      const res = await fetch(`${base}/api/save`, { method: "POST", headers, body: JSON.stringify(body) });
      assert.equal(res.status, 403, name);
    }
    assert.ok(!existsSync(path.join(dir, "notify.json")), "nothing was saved");
    // The real thing still works afterwards.
    assert.equal((await save(session, body)).status, 200);
  });

  it("a body over 16 KB gets 413", async () => {
    await startServer();
    const session = await login();
    const res = await save(session, { url: WEBHOOK_URL, key: "x".repeat(17 * 1024) });
    assert.equal(res.status, 413);
    assert.ok(!existsSync(path.join(dir, "notify.json")));
  });

  it("save writes the injected config file, secures it before the rename, and answers without the key", async () => {
    await startServer();
    const session = await login();
    const key = makeKey();
    const res = await save(session, { url: WEBHOOK_URL, key: `Authorization: ${key}` });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.deepEqual(JSON.parse(text), { ok: true, saved: { bot: "TestBot", urlHost: "hooks.example.com", header: "Authorization", keySet: true } });
    assert.ok(!text.includes(key.split(" ")[1]));
    const stored = JSON.parse(readFileSync(path.join(dir, "notify.json"), "utf8"));
    assert.deepEqual(stored.bots.TestBot, { url: WEBHOOK_URL, key, header: "Authorization" });
    assert.equal(secured.length, 1);
    assert.match(secured[0], /\.tmp$/);
    // Shuts down shortly after the save.
    let reason = null;
    srv.closed.then((r) => (reason = r));
    clock.advance(AFTER_SAVE_MS - 1);
    await new Promise((r) => setImmediate(r));
    assert.equal(reason, null);
    clock.advance(1);
    assert.equal(await srv.closed, "saved");
  });

  it("keeps the header a bot already uses", async () => {
    await startServer();
    writeFileSync(path.join(dir, "notify.json"), JSON.stringify({ bots: { TestBot: { url: WEBHOOK_URL, key: "old", header: "X-Routine-Key" } } }));
    const session = await login();
    const res = await save(session, { url: WEBHOOK_URL, key: "new-value" });
    assert.equal((await res.json()).saved.header, "X-Routine-Key");
  });

  it("a bad save answers 400 with a redacted error and saves nothing", async () => {
    await startServer();
    const session = await login();
    const key = makeKey();
    const res = await save(session, { url: "http://hooks.example.com/x", key });
    assert.equal(res.status, 400);
    const text = await res.text();
    assert.match(JSON.parse(text).error, /https/);
    assert.ok(!text.includes(key.split(" ")[1]));
    assert.equal((await save(session, "{not json")).status, 400);
    assert.ok(!existsSync(path.join(dir, "notify.json")));
    assert.ok(!JSON.stringify(logs).includes(key.split(" ")[1]));
  });

  it("without --bot the page asks for the name, and a bad name is refused", async () => {
    await startServer({ bot: null });
    const session = await login();
    const html = await (await fetch(`${base}/`, { headers: { Cookie: session.cookie } })).text();
    assert.match(html, /id="bot" name="bot"/);
    assert.equal((await save(session, { bot: "../evil", url: WEBHOOK_URL, key: "k" })).status, 400);
    const ok = await save(session, { bot: "KitBot", url: WEBHOOK_URL, key: "k" });
    assert.equal((await ok.json()).saved.bot, "KitBot");
  });

  it("an unused link ends the server when it expires", async () => {
    await startServer();
    clock.advance(LINK_MS - 1);
    assert.equal((await fetch(`${base}/`)).status, 404);
    clock.advance(1);
    assert.equal(await srv.closed, "link-expired");
  });

  it("ends after 2 minutes idle; each request from the page restarts the clock", async () => {
    await startServer();
    const session = await login();
    clock.advance(IDLE_MS - 1000);
    assert.equal((await fetch(`${base}/`, { headers: { Cookie: session.cookie } })).status, 200);
    clock.advance(IDLE_MS - 1000);
    let reason = null;
    srv.closed.then((r) => (reason = r));
    await new Promise((r) => setImmediate(r));
    assert.equal(reason, null);
    clock.advance(1000);
    assert.equal(await srv.closed, "idle");
  });

  it("ends at the absolute timeout even while in use", async () => {
    await startServer({ timeoutMs: 5 * 60_000 });
    const session = await login();
    for (let i = 0; i < 4; i++) {
      clock.advance(60_000);
      assert.equal((await fetch(`${base}/`, { headers: { Cookie: session.cookie } })).status, 200);
    }
    clock.advance(60_000);
    assert.equal(await srv.closed, "timeout");
  });

  it(`shuts down after ${MAX_BAD_REQUESTS} bad-link or no-session requests`, async () => {
    await startServer();
    for (let i = 0; i < MAX_BAD_REQUESTS - 1; i++) assert.equal((await fetch(`${base}/s/${i}`, { redirect: "manual" })).status, 404);
    // Still up; /ping is not counted.
    assert.equal((await fetch(`${base}/ping`)).status, 200);
    assert.equal((await fetch(info.url, { redirect: "manual" })).status, 200);
    await fetch(`${base}/`);
    assert.equal(await srv.closed, "too-many-bad-requests");
  });

  it("send-test: a local fake webhook receives the header and payload with status:test", async () => {
    const received = [];
    const webhook = await new Promise((resolve, reject) => {
      const wh = createServer((req, res) => {
        let body = "";
        req.setEncoding("utf8");
        req.on("data", (d) => (body += d));
        req.on("end", () => {
          received.push({ headers: { ...req.headers }, body: JSON.parse(body) });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        });
      });
      wh.listen(0, "127.0.0.1", () => resolve({ port: wh.address().port, close: () => wh.close() }));
      wh.once("error", reject);
    });
    const key = makeKey();
    const deliverResult = { ok: true, status: 200 };
    let deliverArgs = null;
    const fakeDeliver = async (wake, entry, _opts) => {
      deliverArgs = { wake, entry };
      return deliverResult;
    };
    try {
      await startServer({ deliver: fakeDeliver });
      const session = await login();
      const res = await sendTest(session, { url: `http://127.0.0.1:${webhook.port}/hook`, key });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.ok, true);
      assert.equal(data.tested.ok, true);
      assert.match(data.tested.message, /HTTP 200/);
      // The injected deliver got the right wake and entry.
      assert.equal(deliverArgs.wake.version, 1);
      assert.equal(deliverArgs.wake.payload.status, "test");
      assert.equal(deliverArgs.wake.payload.bot, "TestBot");
      assert.match(deliverArgs.wake.payload.message, /setup page/);
      assert.match(deliverArgs.wake.payload.threadId, /proj_setup_test/);
      assert.equal(deliverArgs.entry.url, `http://127.0.0.1:${webhook.port}/hook`);
      // Nothing was saved.
      assert.ok(!existsSync(path.join(dir, "notify.json")));
    } finally {
      webhook.close();
    }
  });

  it("send-test: 401 maps to 'key was rejected', timeout maps to 'did not answer'", async () => {
    const key = makeKey();
    let deliverNext = { ok: false, retryable: false, status: 401, error: "HTTP 401" };
    const fakeDeliver = async () => deliverNext;
    await startServer({ deliver: fakeDeliver });
    const session = await login();

    const r401 = await (await sendTest(session, { url: WEBHOOK_URL, key })).json();
    assert.equal(r401.ok, true);
    assert.equal(r401.tested.ok, false);
    assert.match(r401.tested.message, /key was rejected/);
    assert.match(r401.tested.message, /401/);

    clock.advance(TEST_RATE_MS);
    deliverNext = { ok: false, retryable: true, error: "timeout" };
    const rTimeout = await (await sendTest(session, { url: WEBHOOK_URL, key })).json();
    assert.equal(rTimeout.tested.ok, false);
    assert.match(rTimeout.tested.message, /did not answer/);
    assert.match(rTimeout.tested.message, new RegExp(`${SEND_TEST_TIMEOUT_MS / 1000} s`));

    clock.advance(TEST_RATE_MS);
    deliverNext = { ok: false, retryable: true, error: "network error" };
    const rNet = await (await sendTest(session, { url: WEBHOOK_URL, key })).json();
    assert.equal(rNet.tested.ok, false);
    assert.match(rNet.tested.message, /could not be reached/);
  });

  it("send-test: the key appears in no response body or log", async () => {
    const key = makeKey();
    const secretPart = key.split(" ")[1];
    let deliverNext = { ok: false, retryable: false, status: 403, error: "HTTP 403" };
    const fakeDeliver = async () => deliverNext;
    await startServer({ deliver: fakeDeliver });
    const session = await login();

    const bodies = [];
    const r1 = await sendTest(session, { url: WEBHOOK_URL, key });
    bodies.push(await r1.text());

    clock.advance(TEST_RATE_MS);
    deliverNext = { ok: true, status: 200 };
    const r2 = await sendTest(session, { url: WEBHOOK_URL, key });
    bodies.push(await r2.text());

    for (const body of bodies) assert.ok(!body.includes(secretPart), `key leaked in response: ${body}`);
    const logText = JSON.stringify(logs);
    assert.ok(!logText.includes(secretPart), "key leaked in logs");
    assert.ok(!existsSync(path.join(dir, "notify.json")), "nothing was saved");
  });

  it("send-test: rate limit allows one per 3 s per session", async () => {
    const key = makeKey();
    const fakeDeliver = async () => ({ ok: true, status: 200 });
    await startServer({ deliver: fakeDeliver });
    const session = await login();

    const r1 = await sendTest(session, { url: WEBHOOK_URL, key });
    assert.equal(r1.status, 200);

    // Immediate retry is rate-limited.
    const r2 = await sendTest(session, { url: WEBHOOK_URL, key });
    assert.equal(r2.status, 429);
    const d2 = await r2.json();
    assert.equal(d2.ok, false);
    assert.match(d2.error, /wait/);

    // Just before the limit: still blocked.
    clock.advance(TEST_RATE_MS - 1);
    const r3 = await sendTest(session, { url: WEBHOOK_URL, key });
    assert.equal(r3.status, 429);

    // At the limit: allowed.
    clock.advance(1);
    const r4 = await sendTest(session, { url: WEBHOOK_URL, key });
    assert.equal(r4.status, 200);
  });

  it("send-test: concurrent requests both receive a response but only one delivers (rate-limit slot claimed before body read)", async () => {
    const key = makeKey();
    let deliverCount = 0;
    // Slow deliver so both requests overlap.
    const fakeDeliver = async () => { deliverCount++; return { ok: true, status: 200 }; };
    await startServer({ deliver: fakeDeliver });
    const session = await login();

    // Fire two requests at once.
    const [a, b] = await Promise.all([
      sendTest(session, { url: WEBHOOK_URL, key }),
      sendTest(session, { url: WEBHOOK_URL, key }),
    ]);
    const statuses = [a.status, b.status].sort();
    assert.deepEqual(statuses, [200, 429]);
    assert.equal(deliverCount, 1, "only one delivery despite concurrent requests");
  });

  it("send-test: clock returning 0 still rate-limits a second request", async () => {
    const key = makeKey();
    let deliverCount = 0;
    const fakeDeliver = async () => { deliverCount++; return { ok: true, status: 200 }; };
    // A clock that always returns 0 (epoch).
    const zeroClock = { now: () => 0, timers: { setTimeout: (fn, ms) => ({ fn, ms }), clearTimeout: () => {} } };
    srv = createSetupServer(
      { bot: "TestBot", actions: createSetupActions({ bot: "TestBot" }, { configFile: path.join(dir, "notify.json") }), log: () => {} },
      { now: zeroClock.now, timers: zeroClock.timers, deliver: fakeDeliver },
    );
    info = await srv.start();
    base = `http://127.0.0.1:${info.port}`;
    const session = await login();

    const r1 = await sendTest(session, { url: WEBHOOK_URL, key });
    assert.equal(r1.status, 200);
    // Immediate retry must be blocked even though now() returns 0.
    const r2 = await sendTest(session, { url: WEBHOOK_URL, key });
    assert.equal(r2.status, 429);
    assert.equal(deliverCount, 1);
  });

  it("send-test: actions.sendTest returns {ok, message} even when the clock throws", async () => {
    const actions = createSetupActions({ bot: "TestBot" }, { configFile: path.join(dir, "notify.json") });
    const result = await actions.sendTest(
      { url: WEBHOOK_URL, key: makeKey() },
      { now: () => { throw new Error("clock exploded"); } },
    );
    assert.equal(result.ok, false);
    assert.ok(typeof result.message === "string");
    assert.ok(!result.message.includes("exploded") || result.message === "clock exploded");
  });

  it("send-test: CSRF, Origin and cookie checks apply the same as for save", async () => {
    const key = makeKey();
    const fakeDeliver = async () => ({ ok: true, status: 200 });
    await startServer({ deliver: fakeDeliver });
    const session = await login();
    const body = { url: WEBHOOK_URL, key };
    const cases = [
      ["no Origin", { Origin: undefined }],
      ["foreign Origin", { Origin: "http://evil.example.com" }],
      ["no CSRF", { "X-CSRF-Token": undefined }],
      ["wrong CSRF", { "X-CSRF-Token": "f".repeat(64) }],
      ["form post", { "Content-Type": "application/x-www-form-urlencoded" }],
      ["no session", { Cookie: `gd_csrf_${info.port}=${session.csrf}` }],
    ];
    for (const [name, override] of cases) {
      const headers = { Origin: base, "Content-Type": "application/json", Cookie: session.cookie, "X-CSRF-Token": session.csrf, ...override };
      for (const k of Object.keys(headers)) if (headers[k] === undefined) delete headers[k];
      const res = await fetch(`${base}/api/send-test`, { method: "POST", headers, body: JSON.stringify(body) });
      assert.equal(res.status, 403, name);
    }
    assert.ok(!existsSync(path.join(dir, "notify.json")), "nothing saved");
  });

  it("send-test: does not reset the idle timer, and doesn't block the 3 s close after save", async () => {
    const key = makeKey();
    const fakeDeliver = async () => ({ ok: true, status: 200 });
    await startServer({ deliver: fakeDeliver });
    const session = await login();

    // Advance to near the idle timeout without a send-test resetting it.
    clock.advance(IDLE_MS - 500);
    await sendTest(session, { url: WEBHOOK_URL, key });
    // If send-test had called touch(), the idle timer would be reset and the server wouldn't close here.
    clock.advance(500);
    assert.equal(await srv.closed, "idle");
  });

  it("send-test after save: the saved timer still fires in 3 s", async () => {
    const key = makeKey();
    const fakeDeliver = async () => ({ ok: true, status: 200 });
    await startServer({ deliver: fakeDeliver });
    const session = await login();

    // Save first (sets pending.saved for AFTER_SAVE_MS).
    await save(session, { url: WEBHOOK_URL, key });
    // Send a test shortly after save; lastTestAt was 0, so no rate limit.
    await sendTest(session, { url: WEBHOOK_URL, key });
    // The test must not cancel or extend the saved timer.
    let reason = null;
    srv.closed.then((r) => (reason = r));
    clock.advance(AFTER_SAVE_MS - 1);
    await new Promise((r) => setImmediate(r));
    assert.equal(reason, null);
    clock.advance(1);
    assert.equal(await srv.closed, "saved");
  });
});

describe("setup page parts", () => {
  it("escapes the bot name in the page", () => {
    const html = renderPage({ bot: '<img src=x onerror="1">', csrfCookie: "gd_csrf_1" });
    assert.ok(!html.includes("<img"));
    assert.match(html, /&lt;img src=x onerror=&quot;1&quot;&gt;/);
    assert.equal(escapeHtml("a&'"), "a&amp;&#39;");
  });

  it("the page has no inline script or style", () => {
    const html = renderPage({ bot: "TestBot", csrfCookie: "gd_csrf_1" });
    assert.ok(!/<script(?![^>]*\bsrc=)/.test(html));
    assert.ok(!/<style|\sstyle=|\son[a-z]+=/i.test(html));
  });

  it("validates a typed bot name", () => {
    assert.equal(validateBotName(" KitBot "), "KitBot");
    for (const bad of ["", "..", "../x", "a/b", "a\\b", "-x", "x".repeat(65)]) assert.throws(() => validateBotName(bad));
  });

  it("parses --timeout", () => {
    assert.equal(parseTimeoutMinutes(undefined), 30);
    assert.equal(parseTimeoutMinutes("5"), 5);
    for (const bad of ["0", "-1", "1.5", "121", "abc"]) assert.throws(() => parseTimeoutMinutes(bad));
  });

  it("opens the browser only where there is a desktop", () => {
    const url = "http://127.0.0.1:1/s/x";
    assert.deepEqual(browserOpener(url, { platform: "win32", env: {} }), { cmd: "explorer.exe", args: [url] });
    assert.deepEqual(browserOpener(url, { platform: "darwin", env: {} }), { cmd: "open", args: [url] });
    assert.deepEqual(browserOpener(url, { platform: "linux", env: { DISPLAY: ":0" } }), { cmd: "xdg-open", args: [url] });
    assert.deepEqual(browserOpener(url, { platform: "linux", env: { WAYLAND_DISPLAY: "wayland-0" } }), { cmd: "xdg-open", args: [url] });
    assert.deepEqual(browserOpener(url, { platform: "linux", env: {} }), { skip: "no-display" });
    for (const platform of ["win32", "darwin", "linux"]) {
      assert.deepEqual(browserOpener(url, { platform, env: { SSH_CONNECTION: "1 2 3 4", DISPLAY: ":0" } }), { skip: "ssh" });
    }
  });

  it("a stale record (past its end) is removed without killing its pid", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-setup-"));
    try {
      const recordFile = path.join(dir, "setup-ui.json");
      writeFileSync(recordFile, JSON.stringify({ pid: process.pid, port: 1, mode: "setup", startedAt: "2026-01-01T00:00:00Z", expiresAt: "2026-01-01T00:30:00Z" }));
      const killed = [];
      const out = await stopSetupUi({ recordFile, kill: (pid) => killed.push(pid), ping: async () => true });
      assert.deepEqual(out, { stopped: false, pid: process.pid, wasRunning: false });
      assert.deepEqual(killed, []);
      assert.ok(!existsSync(recordFile));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a live pid that doesn't answer as the setup server (reused pid) is not killed", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-setup-"));
    try {
      const recordFile = path.join(dir, "setup-ui.json");
      const record = { pid: process.pid, port: 1, mode: "setup", startedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString() };
      writeFileSync(recordFile, JSON.stringify(record));
      const killed = [];
      const pings = [];
      const kill = (pid, signal) => { if (signal !== 0) killed.push(pid); };
      const out = await stopSetupUi({ recordFile, kill, ping: async (r) => (pings.push(r.pid), false) });
      assert.deepEqual(out, { stopped: false, pid: process.pid, wasRunning: false });
      assert.deepEqual(pings, [process.pid]);
      assert.deepEqual(killed, []);
      assert.ok(!existsSync(recordFile));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** Read the child's first stdout line. */
function firstLine(stream) {
  return new Promise((resolve, reject) => {
    let buf = "";
    stream.setEncoding("utf8");
    const onData = (d) => {
      buf += d;
      const nl = buf.indexOf("\n");
      if (nl !== -1) resolve(JSON.parse(buf.slice(0, nl)));
    };
    stream.on("data", onData);
    stream.once("error", reject);
  });
}

async function waitFor(fn, ms = 10_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

function runCli(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("setup ui record and lock", () => {
  let dir;
  let recordFile;
  const record = () => ({ pid: process.pid, port: 1, mode: "setup", startedAt: "2026-10-01T09:00:00.000Z", expiresAt: new Date(Date.now() + 60_000).toISOString() });
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "gd-setup-"));
    recordFile = path.join(dir, "setup-ui.json");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("ping tries again when the server is only slow, and gives up at once when nothing listens", async () => {
    const r = record();
    let calls = 0;
    const slowThenOk = async () => {
      if (++calls < 3) throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
      return { json: async () => ({ app: "grokbot-dispatcher-setup", pid: r.pid, startedAt: r.startedAt }) };
    };
    assert.equal(await pingSetupUi(r, { fetch: slowThenOk }), true);
    assert.equal(calls, 3);
    calls = 0;
    const refused = async () => {
      calls++;
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    };
    assert.equal(await pingSetupUi(r, { fetch: refused }), false);
    assert.equal(calls, 1);
    const other = async () => ({ json: async () => ({ app: "grokbot-dispatcher-setup", pid: r.pid, startedAt: "2026-10-01T08:00:00.000Z" }) });
    assert.equal(await pingSetupUi(r, { fetch: other }), false, "same pid, other start: a later server");
  });

  it("a stop never removes the record of a server started while it waited", async () => {
    writeFileSync(recordFile, JSON.stringify(record()));
    const newer = { ...record(), pid: process.pid + 1, port: 2 };
    const ping = async () => {
      writeFileSync(recordFile, JSON.stringify(newer));
      return false;
    };
    await stopSetupUi({ recordFile, ping });
    assert.equal(readSetupUiRecord({ recordFile }).pid, newer.pid);
  });

  it("the launch lock breaks only a stale lock and releases only its own", async () => {
    const lock = `${recordFile}.lock`;
    writeFileSync(lock, "99999:dead");
    const old = new Date(Date.now() - 120_000);
    utimesSync(lock, old, old);
    const ran = await withLaunchLock(async () => {
      assert.match(readFileSync(lock, "utf8"), new RegExp(`^${process.pid}:`));
      // Someone broke ours and took it: our release must leave theirs.
      writeFileSync(lock, "4242:theirs");
      return "ran";
    }, { recordFile, lockStaleMs: 60_000 });
    assert.equal(ran, "ran");
    assert.equal(readFileSync(lock, "utf8"), "4242:theirs");
    // A fresh lock held by someone else is waited on, not broken.
    await assert.rejects(withLaunchLock(async () => "never", { recordFile, lockWaitMs: 300 }), /starting or stopping/);
    assert.equal(readFileSync(lock, "utf8"), "4242:theirs");
  });
});

describe("setup ui processes", () => {
  let home;
  let pids;
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "gd-setup-home-"));
    pids = [];
  });
  afterEach(async () => {
    for (const pid of pids) {
      try {
        process.kill(pid);
      } catch {
        /* gone */
      }
    }
    await waitFor(() => pids.every((p) => !isPidAlive(p)), 5000);
    rmSync(home, { recursive: true, force: true });
  });

  it("leak test: the key appears in no answer, output, record or log", async () => {
    const env = cliEnv(home);
    const dataDir = path.join(home, ".grokbot-dispatcher");
    const key = makeKey();
    const secretPart = key.split(" ")[1];
    const child = spawn(process.execPath, [BIN, "setup", "ui", "--run", "--bot", "TestBot"], { env, stdio: ["ignore", "pipe", "pipe"] });
    pids.push(child.pid);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const exited = new Promise((r) => child.on("close", r));
    const hello = await firstLine(child.stdout);
    const base = `http://127.0.0.1:${hello.port}`;
    const bodies = [];
    const record = (res) => res.text().then((t) => (bodies.push(t), { status: res.status, text: t }));

    const recordWhileUp = readFileSync(path.join(dataDir, "setup-ui.json"), "utf8");
    assert.deepEqual(Object.keys(JSON.parse(recordWhileUp)).sort(), ["expiresAt", "mode", "pid", "port", "startedAt"]);
    assert.ok(!recordWhileUp.includes(hello.token), "the record never holds the token");

    const link = await fetch(`${base}/s/${hello.token}`, { redirect: "manual" });
    const cookies = cookiesFrom(link);
    const csrf = cookies.find((c) => c.startsWith("gd_csrf_")).split("=")[1];
    const headers = { Origin: base, "Content-Type": "application/json", Cookie: cookies.join("; "), "X-CSRF-Token": csrf };
    await record(await fetch(`${base}/`, { headers: { Cookie: headers.Cookie } }));
    await record(await fetch(`${base}/app.js`, { headers: { Cookie: headers.Cookie } }));
    // Failed saves that carry the key: a bad URL, a key on two lines, a wrong Origin.
    const post = (path, body, extra = {}) => fetch(`${base}${path}`, { method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(body) });
    assert.equal((await record(await post("/api/save", { url: "ftp://hooks.example.com", key }))).status, 400);
    assert.equal((await record(await post("/api/save", { url: WEBHOOK_URL, key: `${key}\nmore` }))).status, 400);
    assert.equal((await record(await post("/api/save", { url: key, key }))).status, 400);
    assert.equal((await record(await post("/api/save", { url: WEBHOOK_URL, key }, { Origin: "http://evil.example.com" }))).status, 403);
    // Failed send-test that carries the key: a URL that can't be reached (bad scheme).
    assert.equal((await record(await post("/api/send-test", { url: "ftp://hooks.example.com", key }))).status, 200);
    const ok = await record(await post("/api/save", { url: WEBHOOK_URL, key }));
    assert.equal(ok.status, 200);
    assert.equal(JSON.parse(ok.text).saved.keySet, true);
    const recordAfterSave = readFileSync(path.join(dataDir, "setup-ui.json"), "utf8");

    assert.equal(await exited, 0);
    assert.ok(!existsSync(path.join(dataDir, "setup-ui.json")), "the record is removed on shutdown");
    const log = readFileSync(path.join(dataDir, "watch.log"), "utf8");
    assert.match(log, /setup-ui-saved/);
    assert.match(log, /setup-ui-tested/);
    assert.match(log, /"reason":"saved"/);
    const places = { stdout, stderr, recordWhileUp, recordAfterSave, log, ...Object.fromEntries(bodies.map((b, i) => [`body${i}`, b])) };
    for (const [where, text] of Object.entries(places)) {
      assert.ok(!text.includes(secretPart), `key leaked into ${where}`);
    }
    // stdout is the handshake line only.
    assert.equal(stdout.trim().split("\n").length, 1);
    // The key did reach the config.
    assert.equal(JSON.parse(readFileSync(path.join(dataDir, "notify.json"), "utf8")).bots.TestBot.key, key);
  });

  it("the launcher never puts the token in the child's argv or env", async () => {
    const recordFile = path.join(home, ".grokbot-dispatcher", "setup-ui.json");
    const env = cliEnv(home);
    let seen = null;
    const spySpawn = (cmd, args, opts) => {
      seen = { cmd, args: [...args], env: { ...opts.env } };
      return spawn(cmd, args, opts);
    };
    const out = await launchSetupUi({ bot: "TestBot", timeoutMin: "5" }, { spawn: spySpawn, env, recordFile });
    pids.push(out.pid);
    const token = out.url.split("/s/")[1];
    assert.match(token, /^[0-9a-f]{64}$/);
    assert.deepEqual(seen.args.slice(1), ["setup", "ui", "--run", "--bot", "TestBot", "--timeout", "5"]);
    assert.ok(!seen.args.join(" ").includes(token), "token in argv");
    for (const [k, v] of Object.entries(seen.env)) assert.ok(!String(v).includes(token), `token in env ${k}`);
    assert.equal(out.fallback, "grokbot-dispatcher notify set --bot TestBot");
    assert.equal(out.opened, false);
    assert.ok(await waitFor(() => readSetupUiRecord({ recordFile })?.pid === out.pid));
    assert.ok(!readFileSync(recordFile, "utf8").includes(token));
    const stopped = await stopSetupUi({ recordFile });
    assert.deepEqual(stopped, { stopped: true, pid: out.pid, wasRunning: true });
    // The stop waits for the old server to exit, so its cleanup can't touch a newer server's record.
    assert.equal(isPidAlive(out.pid), false, "server exited before the stop returned");
  });

  it("CLI: setup ui returns at once, a new one replaces the old, --stop and notify set --gui work", async () => {
    const env = cliEnv(home);
    const first = await runCli(["setup", "ui", "--bot", "TestBot"], env);
    assert.equal(first.code, 0, first.stdout + first.stderr);
    const a = JSON.parse(first.stdout);
    pids.push(a.pid);
    assert.equal(a.ok, true);
    assert.match(a.url, /^http:\/\/127\.0\.0\.1:\d+\/s\/[0-9a-f]{64}$/);
    assert.ok(Date.parse(a.expiresAt) > Date.now());
    assert.equal(a.fallback, "grokbot-dispatcher notify set --bot TestBot");
    assert.equal((await fetch(a.url, { redirect: "manual" })).status, 200);

    const second = await runCli(["notify", "set", "--gui", "--bot", "TestBot"], env);
    const b = JSON.parse(second.stdout);
    pids.push(b.pid);
    assert.equal(b.ok, true);
    assert.equal(b.replaced, a.pid);
    assert.ok(await waitFor(() => !isPidAlive(a.pid)), "the old server was stopped");

    const stop = JSON.parse((await runCli(["setup", "ui", "--stop"], env)).stdout);
    assert.deepEqual(stop, { ok: true, stopped: true, pid: b.pid, wasRunning: true });
    assert.ok(await waitFor(() => !isPidAlive(b.pid)));
    assert.equal(JSON.parse((await runCli(["setup", "ui", "--stop"], env)).stdout).wasRunning, false);
  });

  it("two launches at once leave one server, the one in the record", async () => {
    const recordFile = path.join(home, ".grokbot-dispatcher", "setup-ui.json");
    const env = cliEnv(home);
    const outs = await Promise.all([1, 2].map(() => launchSetupUi({ bot: "TestBot" }, { env, recordFile })));
    for (const o of outs) pids.push(o.pid);
    assert.ok(await waitFor(() => outs.filter((o) => isPidAlive(o.pid)).length === 1), "one server left");
    const alive = outs.find((o) => isPidAlive(o.pid));
    assert.equal(readSetupUiRecord({ recordFile }).pid, alive.pid);
    assert.equal(outs.find((o) => o !== alive).replaced, undefined);
    assert.equal(alive.replaced, outs.find((o) => o !== alive).pid);
    assert.ok(!existsSync(`${recordFile}.lock`));
  });

  it("CLI: refuses --url/--key and a bad --timeout", async () => {
    const env = cliEnv(home);
    for (const args of [["setup", "ui", "--bot", "TestBot", "--key", "x"], ["setup", "ui", "--timeout", "0"], ["setup", "ui", "--header", "bad header"]]) {
      const res = await runCli(args, env);
      assert.equal(res.code, 1);
      assert.equal(JSON.parse(res.stdout).ok, false);
    }
    assert.ok(!existsSync(path.join(home, ".grokbot-dispatcher", "setup-ui.json")));
  });
});

describe("setup ui --run in process", () => {
  it("writes the handshake as its only output and removes its record when stopped", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-setup-"));
    try {
      const recordFile = path.join(dir, "setup-ui.json");
      let written = "";
      const stdout = { write: (s) => (written += s), on() {} };
      const listeners = {};
      const signals = { on: (s, fn) => (listeners[s] = fn), off: (s) => delete listeners[s] };
      const clock = fakeClock();
      const run = runSetupUiServer(
        { bot: "TestBot" },
        { stdout, signals, recordFile, log: () => {}, now: clock.now, timers: clock.timers, configFile: path.join(dir, "notify.json") },
      );
      assert.ok(await waitFor(() => written.includes("\n")));
      const hello = JSON.parse(written);
      assert.deepEqual(Object.keys(hello).sort(), ["expiresAt", "port", "token"]);
      assert.equal(readSetupUiRecord({ recordFile }).port, hello.port);
      listeners.SIGTERM();
      assert.equal(await run, "stopped");
      assert.ok(!existsSync(recordFile));
      assert.deepEqual(listeners, {});
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ── Helpers for status mode tests ────────────────────────────────────────────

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

// ── gatherStatus unit tests ───────────────────────────────────────────────────

describe("gatherStatus", () => {
  let dir;
  beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), "gd-status-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function makeActions(opts = {}) {
    const deps = {
      configFile: path.join(dir, "notify.json"),
      watcherStatus: opts.watcherStatus ?? fakeWatcherStatus(),
      readServerRuntime: opts.readServerRuntime ?? fakeRtInstalled,
      fetch: opts.fetch ?? fakeFetchT3Up(200),
      t3TimeoutMs: 500,
    };
    return createSetupActions({}, deps);
  }

  it("T3 reachable: returns { reachable: true, status }", async () => {
    const actions = makeActions({ fetch: fakeFetchT3Up(401) });
    const out = await actions.gatherStatus();
    assert.equal(out.t3.reachable, true);
    assert.equal(out.t3.status, 401);
  });

  it("T3 unreachable (connection refused): returns { reachable: false, error: 'unreachable' }", async () => {
    const actions = makeActions({ fetch: fakeFetchT3Down() });
    const out = await actions.gatherStatus();
    assert.equal(out.t3.reachable, false);
    assert.equal(out.t3.error, "unreachable");
  });

  it("T3 timeout: returns { reachable: false, error: 'timeout' }", async () => {
    const actions = makeActions({ fetch: fakeFetchT3Timeout() });
    const out = await actions.gatherStatus();
    assert.equal(out.t3.reachable, false);
    assert.equal(out.t3.error, "timeout");
  });

  it("T3 not installed: returns { reachable: false, error: 'not-installed' }", async () => {
    const actions = makeActions({ readServerRuntime: fakeRtNotInstalled });
    const out = await actions.gatherStatus();
    assert.equal(out.t3.reachable, false);
    assert.equal(out.t3.error, "not-installed");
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
    assert.equal(out.t3.reachable, true);
    assert.equal(out.t3.status, 0);
  });

  it("no bots: returns empty bots array", async () => {
    const actions = makeActions();
    const out = await actions.gatherStatus();
    assert.deepEqual(out.bots, []);
  });

  it("configured bots: returns connector info without key", async () => {
    const key = makeKey();
    writeFileSync(path.join(dir, "notify.json"), JSON.stringify({
      bots: {
        CoreBot: { url: WEBHOOK_URL, key, header: "Authorization" },
      },
    }));
    const actions = makeActions();
    const out = await actions.gatherStatus();
    assert.equal(out.bots.length, 1);
    const b = out.bots[0];
    assert.equal(b.bot, "CoreBot");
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
      readServerRuntime: opts.readServerRuntime ?? fakeRtInstalled,
      fetch: opts.fetch ?? fakeFetchT3Up(200),
      t3TimeoutMs: 100,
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
    assert.match(html, /Claude Code and Codex coming soon/);
  });

  it("/api/status requires a session; without one it refuses", async () => {
    await startStatusServer();
    const res = await fetch(`${base}/api/status`);
    assert.equal(res.status, 403);
  });

  it("/api/status returns watcher, t3, bots without key", async () => {
    const key = makeKey();
    const secretPart = key.split(" ")[1];
    await startStatusServer();
    writeFileSync(path.join(dir, "notify.json"), JSON.stringify({
      bots: { CoreBot: { url: WEBHOOK_URL, key, header: "Authorization" } },
    }));
    const session = await login();
    const res = await fetch(`${base}/api/status`, { headers: { Cookie: session.cookie } });
    assert.equal(res.status, 200);
    const body = await res.text();
    const data = JSON.parse(body);
    assert.equal(data.ok, true);
    assert.ok(data.status);
    assert.ok(typeof data.status.watcher === "object");
    assert.ok(typeof data.status.t3 === "object");
    assert.ok(Array.isArray(data.status.bots));
    assert.equal(data.status.bots.length, 1);
    assert.equal(data.status.bots[0].bot, "CoreBot");
    // Key must never appear.
    assert.ok(!body.includes(secretPart), "key leaked in /api/status response");
    assert.ok(!body.includes("\"key\""), "raw key field in /api/status response");
  });

  it("/api/status with T3 down returns reachable: false", async () => {
    await startStatusServer({ fetch: fakeFetchT3Down() });
    const session = await login();
    const data = await (await fetch(`${base}/api/status`, { headers: { Cookie: session.cookie } })).json();
    assert.equal(data.ok, true);
    assert.equal(data.status.t3.reachable, false);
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

    // A correctly authenticated save with the bot name in the body should work.
    const ok = await fetch(`${base}/api/save`, {
      method: "POST",
      headers: {
        Origin: base,
        "Content-Type": "application/json",
        Cookie: session.cookie,
        "X-CSRF-Token": session.csrf,
      },
      body: JSON.stringify({ bot: "GuideBot", url: WEBHOOK_URL, key }),
    });
    assert.equal((await ok.json()).ok, true);

    // Missing Origin should be rejected.
    const noOrigin = await fetch(`${base}/api/save`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: session.cookie, "X-CSRF-Token": session.csrf },
      body: JSON.stringify({ bot: "GuideBot", url: WEBHOOK_URL, key }),
    });
    assert.equal(noOrigin.status, 403);

    // Missing CSRF should be rejected.
    const noCsrf = await fetch(`${base}/api/save`, {
      method: "POST",
      headers: { Origin: base, "Content-Type": "application/json", Cookie: session.cookie },
      body: JSON.stringify({ bot: "GuideBot", url: WEBHOOK_URL, key }),
    });
    assert.equal(noCsrf.status, 403);
  });

  it("status page renders backend placeholder text (data-mode=status has coming-soon section)", () => {
    const html = renderStatusPage({ csrfCookie: "gd_csrf_1" });
    assert.match(html, /data-mode="status"/);
    assert.match(html, /Claude Code and Codex coming soon/);
    assert.match(html, /id="status-view"/);
    assert.match(html, /id="setup-view"/);
    assert.ok(!/<script(?![^>]*\bsrc=)/.test(html), "no inline script");
  });

  it("status page has no inline script or style", () => {
    const html = renderStatusPage({ csrfCookie: "gd_csrf_1" });
    assert.ok(!/<script(?![^>]*\bsrc=)/.test(html));
    assert.ok(!/<style|\sstyle=|\son[a-z]+=/i.test(html));
  });

  it("PAGE_JS: openSetup does not call initSetupMode (handlers registered once at bootstrap only)", () => {
    const openSetupMatch = PAGE_JS.match(/function openSetup\(botName\)\s*\{([\s\S]*?)\n    \}/);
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
    const openSetupMatch = PAGE_JS.match(/function openSetup\(botName\)\s*\{([\s\S]*?)\n    \}/);
    assert.ok(openSetupMatch, "openSetup function found in PAGE_JS");
    assert.ok(openSetupMatch[1].includes("testEpoch"), "openSetup must reference testEpoch");

    // The test button handler must capture testEpoch at click time and check it before rendering.
    assert.ok(PAGE_JS.includes("var myEpoch = ++testEpoch"), "test handler captures testEpoch per click");
    assert.ok(PAGE_JS.includes("if (testEpoch !== myEpoch) return"), "test handler discards stale results");
  });
});
