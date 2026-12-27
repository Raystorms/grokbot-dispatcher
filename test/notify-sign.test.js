// Grok Bot webhooks signed Stripe-style (`notify set --sign stripe`), `notify set` without a prompt (--url and
// --secret-file) and what a failing answer said (`responseBody`). Synthetic secrets; requests go to this computer only.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { describeBotConfig, findBotConfig, parseNotifyConfig, readNotifyConfig, setBotNotifyConfig } from "../lib/state/notify-config.js";
import { chooseSetupConnector } from "../lib/notifiers/index.js";
import { stripeSignature } from "../lib/notifiers/grokbot.js";
import { RESPONSE_SNIPPET_MAX } from "../lib/notifiers/failure-body.js";
import { deliverWake } from "../lib/notify-send.js";
import { toWake } from "../lib/wake/format.js";
import { RESEND_FIRST_MS } from "../lib/watcher/core/index.js";
import { BOT_ID, GROKBOT_SENDER_SECRET as SECRET, GROKBOT_TOKEN_URL, GROKBOT_WEBHOOK_KEY, GROKBOT_WEBHOOK_URL, ODD_SENDER_SECRET, OPENBOT_SECRET, OPENBOT_URL } from "./fixtures.js";
import { CAPABILITIES } from "../lib/backend/index.js";
import { runNotifyCommand } from "../lib/cli/commands/notify.js";
import { cliEnv, runCliSync } from "./cli-env.js";
import { coreHarness } from "./helpers/core-harness.js";
import { fakeBackend, withFakeBackend } from "./helpers/fake-backend.js";
import { tempHome } from "./helpers/temp.js";

const AT = "2026-10-21T08:00:00.000Z";
const DEFAULT_HEADER = "X-Dispatcher-Signature";
const noRetry = { sleep: async () => {}, retryDelaysMs: [] };
const signedEntry = (url = GROKBOT_WEBHOOK_URL, extra = {}) => parseNotifyConfig(JSON.stringify({ bots: { B: { url, secret: SECRET, sign: "stripe", ...extra } } })).bots.B;
const keyEntry = (url = GROKBOT_WEBHOOK_URL) => parseNotifyConfig(JSON.stringify({ bots: { B: { url, key: `Bearer ${GROKBOT_WEBHOOK_KEY}` } } })).bots.B;

/** What a routine does: recompute the signature from the raw body it received. */
function verified(header, rawBody, secret) {
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header);
  return Boolean(m) && m[2] === createHmac("sha256", secret).update(Buffer.concat([Buffer.from(`${m[1]}.`), rawBody])).digest("hex");
}

/** A local webhook answering with `answer(req)`: `{ status, body, headers }`; `run(url, received)`. */
async function withWebhook(answer, run) {
  const received = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      received.push({ headers: req.headers, body: Buffer.concat(chunks), url: req.url });
      const { status = 200, body = "", headers = {} } = answer(req) ?? {};
      res.writeHead(status, headers).end(body);
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    return await run(`http://127.0.0.1:${server.address().port}/hooks/private-route`, received);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
}

describe("Stripe-style signature", () => {
  it("is t=<seconds>,v1=<lower-case hex HMAC-SHA256 of '<t>.<body>'>", () => {
    // Fixed expected value: `printf '1700000000.{"a":1}' | openssl dgst -sha256 -hmac test`.
    assert.equal(stripeSignature("test", 1700000000, '{"a":1}'), "t=1700000000,v1=baa4d986cfbe1318c57930f77128cb4d4524641d21aaa7d8a313a9bc1e0a3d7b");
  });

  it("verifies against the raw bytes the server receives, non-ASCII text included; the secret is not sent", async () => {
    await withWebhook(() => ({}), async (url, received) => {
      const before = Math.floor(Date.now() / 1000);
      const res = await deliverWake(signedEntry(url), toWake({ status: "completed", at: AT, title: "Çafé 😀 – fix" }), noRetry);
      assert.deepEqual(res, { ok: true, status: 200, attempts: 1 });
      const [{ headers, body }] = received;
      const header = headers[DEFAULT_HEADER.toLowerCase()];
      assert.ok(verified(header, body, SECRET), header);
      assert.ok(!verified(header, Buffer.concat([body, Buffer.from(" ")]), SECRET), "another body does not verify");
      assert.ok(!verified(header, body, `${SECRET}x`), "nor another secret");
      const t = Number(/^t=(\d+)/.exec(header)[1]);
      assert.ok(t >= before && t <= Math.floor(Date.now() / 1000));
      assert.equal(headers.authorization, undefined);
      assert.ok(!(JSON.stringify(headers) + body).includes(SECRET));
      assert.equal(JSON.parse(body).title, "Çafé 😀 – fix");
    });
  });

  it("each attempt is signed with its own time, in the header asked for", async () => {
    const seen = [];
    let now = 1_700_000_000_999;
    const fetch = async (_url, init) => (seen.push(init), (now += 5000), { ok: seen.length > 1, status: seen.length > 1 ? 200 : 503 });
    const res = await deliverWake(signedEntry(undefined, { header: "X-My-Sig" }), toWake({ at: AT }), { fetch, now: () => now, sleep: async () => {}, retryDelaysMs: [1] });
    assert.equal(res.ok, true);
    assert.deepEqual(seen.map((i) => i.headers["X-My-Sig"].split(",")[0]), ["t=1700000000", "t=1700000005"]);
    for (const i of seen) assert.ok(verified(i.headers["X-My-Sig"], Buffer.from(i.body), SECRET));
  });

  it("a redirect is an answer: the signed body goes nowhere else", async () => {
    await withWebhook((req) => (req.url === "/other" ? {} : { status: 307, headers: { location: "/other" } }), async (url, received) => {
      const res = await deliverWake(signedEntry(url), toWake({}), noRetry);
      assert.deepEqual([res.ok, res.status, res.permanent, received.length], [false, 307, true, 1]);
    });
  });

  it("a key still goes as it always did: Authorization, verbatim, no signature", async () => {
    await withWebhook(() => ({}), async (url, received) => {
      assert.equal((await deliverWake(keyEntry(url), toWake({ at: AT }), noRetry)).ok, true);
      assert.equal(received[0].headers.authorization, `Bearer ${GROKBOT_WEBHOOK_KEY}`);
      assert.equal(received[0].headers[DEFAULT_HEADER.toLowerCase()], undefined);
    });
  });
});

describe("notify.json entry that signs", () => {
  it("is normalized with the default header and described without the secret", () => {
    assert.deepEqual(signedEntry(undefined, { secret: ` ${SECRET}\n` }), { type: "grokbot", url: GROKBOT_WEBHOOK_URL, secret: SECRET, header: DEFAULT_HEADER, sign: "stripe" });
    assert.deepEqual(describeBotConfig("B", signedEntry()), { bot: "B", configured: true, urlHost: "example.com", header: DEFAULT_HEADER, sign: "stripe", secretSet: true });
  });

  it("an unknown scheme is unusable: it never falls back to sending the secret", () => {
    assert.equal(signedEntry(undefined, { sign: "rot13" }), undefined);
    assert.equal(signedEntry(undefined, { sign: "rot13", key: SECRET }), undefined);
  });

  it("the setup page, which pastes a key, does not put it in the signature's header", () => {
    assert.equal(chooseSetupConnector({ connector: "grokbot", existing: signedEntry() }).header, undefined);
    assert.equal(chooseSetupConnector({ connector: "grokbot", existing: { ...keyEntry(), header: "X-Key" } }).header, "X-Key");
  });
});

describe("notify set without a prompt (the real CLI)", () => {
  /** A home with a secret file (none when `text` is null); `set(...args)` runs notify set with it. */
  function setup(text = `${SECRET}\n`) {
    const home = tempHome("gd-notify-sign-");
    const file = path.join(home, "secret.txt");
    if (text !== null) writeFileSync(file, text);
    const configFile = path.join(home, ".grokbot-dispatcher", "notify.json");
    const run = (args, input = "") => {
      const r = runCliSync(["notify", ...args], { env: cliEnv(home), input });
      assert.ok(!(r.stdout + r.stderr).includes(SECRET), "the secret is never shown");
      return r;
    };
    return {
      file,
      configFile,
      run,
      set: (...args) => run(["set", "--bot", BOT_ID, "--url", GROKBOT_WEBHOOK_URL, "--secret-file", file, ...args]),
      saved: () => findBotConfig(readNotifyConfig({ configFile }), BOT_ID),
    };
  }

  it("saves a signing bot from the file and deletes the file", () => {
    const s = setup();
    const r = s.set("--sign", "stripe", "--delete-secret-file");
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(
      { ...r.json, configPath: undefined },
      { ok: true, saved: true, configPath: undefined, connector: "grokbot", bot: BOT_ID, configured: true, urlHost: "example.com", header: DEFAULT_HEADER, sign: "stripe", secretSet: true, secretFileDeleted: true },
    );
    assert.ok(!existsSync(s.file));
    assert.deepEqual(s.saved(), { type: "grokbot", url: GROKBOT_WEBHOOK_URL, secret: SECRET, header: DEFAULT_HEADER, sign: "stripe" });
    assert.equal(s.run(["list"]).json.bots[0].sign, "stripe");
  });

  it("without --delete-secret-file the file stays; without --sign it is a key in Authorization; openbot works too", () => {
    const s = setup(`Authorization: Bearer ${GROKBOT_WEBHOOK_KEY}\r\n`);
    const r = s.set();
    assert.equal(r.code, 0, r.stderr);
    assert.equal("secretFileDeleted" in r.json, false);
    assert.ok(existsSync(s.file));
    assert.deepEqual(s.saved(), { type: "grokbot", url: GROKBOT_WEBHOOK_URL, key: `Bearer ${GROKBOT_WEBHOOK_KEY}`, header: "Authorization" });
    writeFileSync(s.file, OPENBOT_SECRET);
    assert.equal(s.run(["set", "--bot", BOT_ID, "--connector", "openbot", "--url", OPENBOT_URL, "--secret-file", s.file]).code, 0);
    assert.deepEqual(s.saved(), { type: "openbot", url: OPENBOT_URL, secret: OPENBOT_SECRET });
  });

  it("reads the UTF-16 file PowerShell's > writes", () => {
    const s = setup(Buffer.from(`\ufeff${SECRET}\r\n`, "utf16le"));
    assert.equal(s.set("--sign", "stripe").code, 0);
    assert.equal(s.saved().secret, SECRET);
  });

  it("a signing bot keeps signing when set again, at the prompt too, until --connector grokbot", () => {
    const s = setup();
    const piped = (secret, ...args) => s.run(["set", "--bot", BOT_ID, ...args], `${GROKBOT_WEBHOOK_URL}\n${secret}\n`);
    assert.equal(piped("first", "--sign", "stripe", "--header", "X-My-Sig").json.header, "X-My-Sig");
    assert.equal(piped("second").json.sign, "stripe");
    assert.equal(s.saved().header, "X-My-Sig", "the header stays with the signature");
    assert.deepEqual([s.saved().secret, s.saved().key], ["second", undefined]);
    assert.equal(piped("second", "--connector", "grokbot", "--sign", "stripe").json.header, "X-My-Sig");
    assert.equal(piped("Bearer third", "--connector", "grokbot").json.keySet, true);
    assert.deepEqual(s.saved(), { type: "grokbot", url: GROKBOT_WEBHOOK_URL, key: "Bearer third", header: "Authorization" });
  });

  it("a missing, empty or non-text file is refused by name, and nothing is saved", () => {
    for (const [text, message] of [[null, /--secret-file not found: .*secret\.txt/], [" \n", /--secret-file is empty/], [Buffer.from(SECRET, "utf16le"), /not UTF-8/], [Buffer.from([0x61, 0xff, 0x62]), /not UTF-8/]]) {
      const s = setup(text);
      const r = s.set("--sign", "stripe", "--delete-secret-file");
      assert.equal(r.code, 1);
      assert.match(r.json.error, message);
      assert.ok(!existsSync(s.configFile));
      assert.equal(existsSync(s.file), text !== null);
    }
  });

  it("keeps the secret file when the save is refused", () => {
    const s = setup();
    for (const [args, message] of [
      [["--sign", "rot13"], /--sign takes: stripe/],
      [["--sign="], /--sign takes: stripe/],
      [["--sign", "stripe", "--connector", "openbot"], /--sign is for the grokbot connector/],
      [["--sign", "stripe", "--header", "bad header"], /Invalid header name/],
      [["--sign", "stripe", "--url", "http://example.com/hook"], /https/],
      [["--gui"], /--gui takes no/],
    ]) {
      const r = s.set("--delete-secret-file", ...args);
      assert.equal(r.code, 1, args.join(" "));
      assert.match(r.json.error, message);
    }
    assert.ok(existsSync(s.file) && !existsSync(s.configFile));
  });

  it("--url and --secret-file go together, and a key is still never an argument", () => {
    const s = setup();
    assert.match(s.run(["set", "--bot", BOT_ID, "--url", GROKBOT_WEBHOOK_URL]).json.error, /together/);
    assert.match(s.run(["set", "--bot", BOT_ID, "--secret-file", s.file]).json.error, /together/);
    assert.match(s.run(["set", "--bot", BOT_ID, "--delete-secret-file"]).json.error, /goes with --secret-file/);
    assert.match(s.run(["set", "--bot", BOT_ID, "--key", "x"]).json.error, /Do not pass --key/);
  });

  it("a signing bot refuses an Authorization line pasted as its secret", () => {
    const s = setup();
    assert.equal(s.set("--sign", "stripe").code, 0);
    writeFileSync(s.file, `Authorization: Bearer ${GROKBOT_WEBHOOK_KEY}`);
    const r = s.set();
    assert.equal(r.code, 1);
    assert.match(r.json.error, /--connector grokbot/);
    assert.ok(!r.stdout.includes(GROKBOT_WEBHOOK_KEY));
    assert.equal(s.saved().secret, SECRET);
  });

  it("does not call a link to the secret deleted", { skip: process.platform === "win32" }, () => {
    const s = setup();
    const link = `${s.file}.link`;
    symlinkSync(s.file, link);
    const r = s.set("--sign", "stripe", "--secret-file", link, "--delete-secret-file");
    assert.deepEqual([r.json.saved, r.json.secretFileDeleted], [true, false]);
    assert.match(r.json.warning, /it is a link/);
    assert.ok(existsSync(s.file));
  });

  it("says so when the file can't be deleted: the save stands", { skip: process.platform === "win32" || process.getuid?.() === 0 }, () => {
    const s = setup();
    const dir = path.join(path.dirname(s.file), "locked");
    mkdirSync(dir);
    const file = path.join(dir, "secret.txt");
    writeFileSync(file, SECRET);
    chmodSync(dir, 0o500);
    const r = s.set("--sign", "stripe", "--secret-file", file, "--delete-secret-file");
    chmodSync(dir, 0o700);
    assert.equal(r.code, 0);
    assert.equal(r.json.secretFileDeleted, false);
    assert.match(r.json.warning, /could not be deleted/);
    assert.equal(s.saved().secret, SECRET);
  });
});

describe("what a failing answer said", () => {
  const say = (body, { status = 400, entry = signedEntry, headers } = {}) => withWebhook(() => ({ status, body, headers }), (url) => deliverWake(entry(url), toWake({ at: AT }), noRetry));

  it("is given next to the status", async () => {
    const body = '{"error":"Automation daily-wake is disabled"}';
    assert.deepEqual(await say(body, { status: 409 }), { ok: false, status: 409, attempts: 1, error: "HTTP 409", responseBody: body, permanent: true });
    assert.equal((await say(body, { status: 503, entry: keyEntry })).responseBody, body);
    const openbot = (url) => parseNotifyConfig(JSON.stringify({ bots: { B: { type: "openbot", url, secret: OPENBOT_SECRET } } })).bots.B;
    assert.equal((await say("routine paused", { entry: openbot })).responseBody, "routine paused");
  });

  it("is one short line, and left out when there is nothing to say", async () => {
    assert.equal((await say("  two\r\n\tlines\u0000 \u001b[31mred ")).responseBody, "two lines [31mred");
    const long = (await say("word ".repeat(200_000))).responseBody;
    assert.equal(long.length, RESPONSE_SNIPPET_MAX);
    assert.match(long, /…$/);
    assert.ok((await say("😀".repeat(400))).responseBody.isWellFormed(), "never half a character");
    assert.equal("responseBody" in (await say(" \n ")), false);
    assert.equal("responseBody" in (await say("")), false);
  });

  it("never repeats the bot's key, secret or webhook path that a server echoes", async () => {
    const signed = await say(`bad secret ${SECRET} for /hooks/private-route`);
    assert.equal(signed.responseBody, "bad secret [redacted] for [redacted]");
    const bare = await say(`no such key: ${GROKBOT_WEBHOOK_KEY}`, { entry: keyEntry });
    assert.ok(!bare.responseBody.includes(GROKBOT_WEBHOOK_KEY));
    assert.ok(!(await say("token: abcd1234efgh")).responseBody.includes("abcd1234efgh"), "other secrets by their shape");
  });

  it("nor a part of the webhook's URL, as it is or decoded; plain words of it stay", async () => {
    const entry = signedEntry(GROKBOT_TOKEN_URL);
    const fetch = async () => new Response("No hooks routine tok_9f3kQ2x, t abc/9x or abc%2F9x, plainval", { status: 404 });
    assert.equal((await deliverWake(entry, toWake({}), { ...noRetry, fetch })).responseBody, "No hooks routine [redacted], t [redacted] or [redacted], [redacted]");
  });

  it("nor a secret written back in another encoding, or cut off partway", async () => {
    const entry = signedEntry(undefined, { secret: ODD_SENDER_SECRET });
    const said = async (body) => (await deliverWake(entry, toWake({}), { ...noRetry, fetch: async () => ({ ok: false, status: 401, body }) })).responseBody;
    const text = (s) => new Response(s).body;
    const ascii = JSON.stringify(ODD_SENDER_SECRET).replace("é", "\\u00e9");
    const written = [ascii, ascii.replace("/", "\\/"), JSON.stringify(ascii), encodeURIComponent(ODD_SENDER_SECRET), encodeURIComponent(ODD_SENDER_SECRET).toLowerCase().replace("xk", "Xk").replace("p", "P"), ODD_SENDER_SECRET.replace("&", "&amp;").replace("é", "&#xe9;")];
    for (const form of written) assert.equal((await said(text(`bad ${form} given`))).replaceAll('"', ""), "bad [redacted] given", form);
    let sent = false;
    const broken = new ReadableStream({ pull: (c) => (sent ? c.error(new Error("reset")) : ((sent = true), c.enqueue(Buffer.from("bad key q7/Xk\\u00e")))) }, { highWaterMark: 0 });
    assert.equal(await said(broken), "bad key [redacted]");
  });

  it("nor the wake's own text a server echoes: watch.log holds no turn text", async () => {
    const payload = { at: AT, status: "completed", result: { lastMessage: "The private plan is to rename everything" }, usage: { email: "alex@example.com" } };
    const fetch = async (_url, init) => new Response(`invalid input: ${init.body.slice(0, 5000)} (field result)`, { status: 422 });
    const { responseBody } = await deliverWake(keyEntry(), toWake(payload), { ...noRetry, fetch });
    assert.equal(responseBody, "invalid input: [wake text] (field result)");
    const part = await deliverWake(keyEntry(), toWake(payload), { ...noRetry, fetch: async () => new Response("bad value: private plan is to; alex@example.com", { status: 422 }) });
    assert.equal(part.responseBody, "bad value:[wake text]; [wake text]");
  });

  it("nor that text in another encoding, whatever its language", async () => {
    const lastMessage = "Секретный план: \"раз\"\nдва\nтри и четыре";
    const ascii = (s) => s.replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
    for (const echo of [ascii(JSON.stringify(lastMessage)), JSON.stringify(ascii(JSON.stringify(lastMessage))), encodeURIComponent(lastMessage)]) {
      const { responseBody } = await deliverWake(keyEntry(), toWake({ result: { lastMessage } }), { ...noRetry, fetch: async () => new Response(`bad input <${echo}>`, { status: 422 }) });
      assert.match(responseBody, /^bad input <\W{0,3}\[wake text\]\W{0,3}>$/, echo);
    }
  });

  it("a signed wake's 401 is tried again when this computer's clock is off, and only then", async () => {
    const answered = (entry, date) => deliverWake(entry, toWake({}), { ...noRetry, now: () => Date.parse(AT), fetch: async () => new Response("", { status: 401, headers: { date } }) });
    const late = new Date(Date.parse(AT) + 10 * 60_000).toUTCString();
    assert.deepEqual(await answered(signedEntry(), late), { ok: false, status: 401, attempts: 1, error: "HTTP 401 (clock)" });
    assert.equal((await answered(signedEntry(), new Date(AT).toUTCString())).permanent, true);
    assert.equal((await answered(keyEntry(), late)).permanent, true, "a key has no time in it");
  });

  it("a short webhook path does not garble the message", async () => {
    const fetch = async () => new Response("Not found: /a b /api/ok", { status: 404 });
    assert.equal((await deliverWake(keyEntry("https://example.com/a"), toWake({}), { ...noRetry, fetch })).responseBody, "Not found: /a b /api/ok");
  });

  it("a body that never ends does not hold up the delivery, and what came of it is shown", async () => {
    const server = createServer((_req, res) => res.writeHead(503).write("host is busy"));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const started = Date.now();
    const res = await deliverWake(keyEntry(`http://127.0.0.1:${server.address().port}/x`), toWake({}), noRetry);
    server.closeAllConnections();
    server.close();
    assert.deepEqual([res.status, res.error, res.responseBody], [503, "HTTP 503", "host is busy"]);
    assert.ok(Date.now() - started < 8000, "well before the 15 s a request may take");
  });

  it("a body that breaks off leaves the status standing", async () => {
    const body = new ReadableStream({ pull: (c) => c.error(new Error("reset")) });
    const res = await deliverWake(signedEntry(), toWake({}), { ...noRetry, fetch: async () => ({ ok: false, status: 502, body }) });
    assert.deepEqual(res, { ok: false, status: 502, attempts: 1, error: "HTTP 502" });
  });

  it("is in the watcher's notify-failed lines, for a first send and a re-send", async () => {
    let ok = true;
    const answer = async () => (ok ? { ok: true, status: 200 } : new Response("Automation x is disabled", { status: 409 }));
    const h = coreHarness({
      now: Date.parse(AT) + 60_000,
      createdAt: "2026-10-21T07:00:00.000Z",
      wakePolicy: "all",
      tracked: [{ bot: "B", threadId: "th_1" }, { bot: "B", threadId: "th_2" }],
      bots: { B: signedEntry() },
      post: (entry, payload) => deliverWake(entry, toWake(payload), { ...noRetry, fetch: answer }),
      extra: { baseline: false },
    });
    const ended = (id) => ({ id, projectId: "p", title: id, status: "completed", latestRunId: `run_${id}`, latestRunCompletedAt: AT, pendingRuntimeRequest: null });
    await h.snapshot([ended("th_1")]);
    ok = false;
    await h.advance(RESEND_FIRST_MS + 1000, { evaluate: true });
    await h.snapshot([ended("th_1"), ended("th_2")]);
    const failed = h.logs.filter((l) => l.event === "notify-failed");
    assert.deepEqual(failed.map((l) => [l.threadId, l.resend, l.http, l.error, l.responseBody]), [
      ["th_1", 1, 409, "HTTP 409", "Automation x is disabled"],
      ["th_2", undefined, 409, "HTTP 409", "Automation x is disabled"],
    ]);
    assert.ok(!JSON.stringify(h.logs).includes(SECRET));
  });

  it("is in notify test's output, which signs its wake too", async () => {
    const home = tempHome("gd-notify-test-");
    const live = { id: "th_1", projectId: "p", title: "Fix", status: "completed", latestRunId: "run_1", latestRunCompletedAt: AT, pendingRuntimeRequest: null };
    const unused = Object.fromEntries(CAPABILITIES.events.map((m) => [m, () => null]));
    const backend = fakeBackend({
      name: "fake-notify",
      events: { ...unused, snapshot: async () => ({ threads: [live] }), projection: async () => null },
      usage: { read: async () => ({}), wakeReader: () => ({ forWake: async () => ({ at: AT, self: null }) }) },
    });
    await withWebhook(() => ({ status: 403, body: "Automation daily-wake is disabled\n" }), async (url, received) => {
      const setup = () => setBotNotifyConfig(BOT_ID, { url, key: SECRET, sign: "stripe" });
      const out = await withFakeBackend(backend, { home, threads: [{ threadId: "th_1" }], setup }, () => runNotifyCommand("test", { values: { bot: BOT_ID }, flags: {} }));
      assert.deepEqual([out.ok, out.http, out.error, out.responseBody], [false, 403, "HTTP 403", "Automation daily-wake is disabled"]);
      assert.ok(verified(received[0].headers[DEFAULT_HEADER.toLowerCase()], received[0].body, SECRET));
      assert.ok(!JSON.stringify(out).includes(SECRET));
    });
  });
});
