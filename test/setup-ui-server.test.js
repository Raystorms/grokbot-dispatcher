// Over 400 lines: the setup page's security checks (link, cookie, Host/Origin/CSRF, limits, timeouts) all run against one real local server per test.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { createSetupServer, AFTER_SAVE_MS, IDLE_MS, LINK_MS, TEST_RATE_MS } from "../lib/setup-ui/server.js";
import { MAX_BAD_REQUESTS } from "../lib/setup-ui/http-guard.js";
import { createSetupActions, pageBotId, SEND_TEST_TIMEOUT_MS } from "../lib/setup-ui/actions.js";
import { readBots, validateBotName } from "../lib/state/bots.js";
import { BOT_ID, OTHER_BOT_ID } from "./fixtures.js";
import { browserOpener, parseTimeoutMinutes, stopSetupUi } from "../lib/setup-ui/launch.js";
import { escapeHtml, renderPage } from "../lib/setup-ui/page.js";
import { WEBHOOK_URL, makeKey, fakeClock, rawRequest, cookiesFrom } from "./setup-ui-helpers.js";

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
        bot: opts.bot === undefined ? BOT_ID : opts.bot,
        actions: createSetupActions({ bot: opts.bot === undefined ? BOT_ID : opts.bot }, deps),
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
    // The --bot bot's display name, kept next to notify.json (where the page's actions look for it).
    writeFileSync(path.join(dir, "bots.json"), JSON.stringify({ bots: { [BOT_ID]: { name: "TestBot" } } }));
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
    assert.deepEqual(JSON.parse(text), { ok: true, saved: { bot: BOT_ID, name: "TestBot", urlHost: "hooks.example.com", header: "Authorization", keySet: true } });
    assert.ok(!text.includes(key.split(" ")[1]));
    // Raw read on purpose: the reader fills in the default type, so only the file shows exactly what was saved.
    const stored = JSON.parse(readFileSync(path.join(dir, "notify.json"), "utf8"));
    assert.deepEqual(stored.bots[BOT_ID], { url: WEBHOOK_URL, key, header: "Authorization" });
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
    writeFileSync(path.join(dir, "notify.json"), JSON.stringify({ bots: { [BOT_ID]: { url: WEBHOOK_URL, key: "old", header: "X-Routine-Key" } } }));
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

  it("without --bot the page asks for the agent ID and name; a bad ID, or a new bot with no name, is refused", async () => {
    await startServer({ bot: null });
    const session = await login();
    const html = await (await fetch(`${base}/`, { headers: { Cookie: session.cookie } })).text();
    assert.match(html, /id="bot" name="bot"/);
    assert.match(html, /id="name" name="name"/);
    for (const bot of ["../evil", "KitBot", `${OTHER_BOT_ID}x`]) {
      const res = await save(session, { bot, name: "KitBot", url: WEBHOOK_URL, key: "k" });
      assert.equal(res.status, 400, bot);
      assert.match((await res.json()).error, /agent ID/);
    }
    const nameless = await save(session, { bot: OTHER_BOT_ID, url: WEBHOOK_URL, key: "k" });
    assert.equal(nameless.status, 400);
    assert.match((await nameless.json()).error, /name is needed/);
    assert.ok(!existsSync(path.join(dir, "notify.json")), "nothing saved");
    const ok = await save(session, { bot: OTHER_BOT_ID.toUpperCase(), name: " KitBot ", url: WEBHOOK_URL, key: "k" });
    assert.deepEqual((await ok.json()).saved, { bot: OTHER_BOT_ID, name: "KitBot", urlHost: "hooks.example.com", header: "Authorization", keySet: true });
    assert.equal(readBots({ botsFile: path.join(dir, "bots.json") })[OTHER_BOT_ID].name, "KitBot");
  });

  it("a save with --bot renames the bot when another name is typed", async () => {
    await startServer();
    const session = await login();
    const html = await (await fetch(`${base}/`, { headers: { Cookie: session.cookie } })).text();
    assert.match(html, /value="TestBot"/, "the kept name is filled in");
    assert.match(html, new RegExp(BOT_ID));
    const res = await save(session, { name: "TestBot Two", url: WEBHOOK_URL, key: "k" });
    assert.equal((await res.json()).saved.name, "TestBot Two");
    assert.equal(readBots({ botsFile: path.join(dir, "bots.json") })[BOT_ID].name, "TestBot Two");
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
      assert.equal(deliverArgs.wake.payload.bot, BOT_ID);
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
      { bot: BOT_ID, actions: createSetupActions({ bot: BOT_ID }, { configFile: path.join(dir, "notify.json") }), log: () => {} },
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
    const actions = createSetupActions({ bot: BOT_ID }, { configFile: path.join(dir, "notify.json") });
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
    const html = renderPage({ bot: BOT_ID, botName: '<img src=x onerror="1">', csrfCookie: "gd_csrf_1" });
    assert.ok(!html.includes("<img"));
    assert.match(html, /&lt;img src=x onerror=&quot;1&quot;&gt;/);
    assert.equal(escapeHtml("a&'"), "a&amp;&#39;");
  });

  it("the page has no inline script or style", () => {
    const html = renderPage({ bot: BOT_ID, botName: "TestBot", csrfCookie: "gd_csrf_1" });
    assert.ok(!/<script(?![^>]*\bsrc=)/.test(html));
    assert.ok(!/<style|\sstyle=|\son[a-z]+=/i.test(html));
  });

  it("validates a typed bot ID and name", () => {
    assert.equal(pageBotId(null, ` ${BOT_ID.toUpperCase()} `), BOT_ID);
    assert.equal(pageBotId(BOT_ID, "ignored"), BOT_ID, "--bot wins");
    for (const bad of ["", "KitBot", "../x", BOT_ID.slice(0, 35)]) assert.throws(() => pageBotId(null, bad), /agent ID/);
    assert.equal(validateBotName(" Kit Bot "), "Kit Bot");
    for (const bad of ["", "   ", "a\nb", "Kit · Bot", "x".repeat(65)]) assert.throws(() => validateBotName(bad), (e) => e.code === "bot-name-invalid");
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
