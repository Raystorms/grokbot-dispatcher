// Choosing and configuring the openbot connector: notify.json, the setup page's actions, its HTML and script, the
// local server and `notify set --connector`. Only synthetic secrets and fake endpoints: nothing is sent anywhere.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describeBotConfig, findBotConfig, parseNotifyConfig, readNotifyConfig, setBotNotifyConfig } from "../lib/state/notify-config.js";
import { registerNotifier, setupConnector, setupConnectors } from "../lib/notifiers/index.js";
import { createSetupActions } from "../lib/setup-ui/actions.js";
import { createSetupServer } from "../lib/setup-ui/server.js";
import { launchSetupUi } from "../lib/setup-ui/launch.js";
import { renderPage, renderStatusPage } from "../lib/setup-ui/page.js";
import { connectorTexts } from "../lib/setup-ui/page-client.js";
import { BOT_ID, OPENBOT_SECRET, OPENBOT_URL, OTHER_OPENBOT_SECRET } from "./fixtures.js";
import { cliEnv } from "./cli-env.js";
import { cookiesFrom, fakeClock, fakePage, makeKey, runPage, WEBHOOK_URL } from "./setup-ui-helpers.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const SECRET_BODY = OPENBOT_SECRET.slice(8);

function tmpDeps() {
  const dir = mkdtempSync(path.join(tmpdir(), "gd-openbot-"));
  return { dir, configFile: path.join(dir, "notify.json"), secureSecretFile: () => {} };
}

describe("choosing the connector", () => {
  it("openbot and grokbot can be set up, grokbot is the default, anything else is refused", () => {
    assert.deepEqual(setupConnectors().map((n) => n.type), ["grokbot", "openbot"]);
    assert.equal(setupConnector(undefined).type, "grokbot");
    assert.equal(setupConnector("").type, "grokbot");
    assert.equal(setupConnector(" OpenBot ").type, "openbot");
    assert.throws(() => setupConnector("webhook"), /--connector takes: grokbot, openbot/);
  });

  it("a header goes with grokbot only, said in this one place for the CLI, the launcher and a save", () => {
    assert.equal(setupConnector("grokbot", { header: "X-Key" }).type, "grokbot");
    assert.equal(setupConnector(undefined, { header: "X-Key" }).type, "grokbot");
    assert.equal(setupConnector("openbot", { header: undefined }).type, "openbot");
    assert.throws(() => setupConnector("openbot", { header: "X-Key" }), /^Error: --header is for the grokbot connector$/);
  });
});

describe("notify.json with an openbot entry", () => {
  it("saves { type, url, secret } and reads it back; the description has no secret", () => {
    const deps = tmpDeps();
    const described = setBotNotifyConfig(BOT_ID, { url: OPENBOT_URL, key: OPENBOT_SECRET, connector: "openbot" }, deps);
    assert.deepEqual(described, { bot: BOT_ID, configured: true, connector: "openbot", urlHost: "openbot.example.com", secretSet: true, eventType: "grokbot-dispatcher.wake.v1" });
    assert.deepEqual(findBotConfig(readNotifyConfig(deps), BOT_ID), { type: "openbot", url: OPENBOT_URL, secret: OPENBOT_SECRET });
    assert.ok(!JSON.stringify(described).includes(SECRET_BODY));
  });

  it("refuses a bad secret, a plain-http URL, a header and a made-up connector, and writes nothing", () => {
    const deps = tmpDeps();
    const attempts = [
      [{ url: OPENBOT_URL, key: "whsec_short", connector: "openbot" }, /signing secret/],
      [{ url: OPENBOT_URL, key: "Authorization: Bearer abc", connector: "openbot" }, /signing secret/],
      [{ url: "http://openbot.example.com/hook", key: OPENBOT_SECRET, connector: "openbot" }, /https/],
      [{ url: OPENBOT_URL, key: OPENBOT_SECRET, connector: "openbot", header: "X-Key" }, /--header/],
      [{ url: OPENBOT_URL, key: OPENBOT_SECRET, connector: "nope" }, /--connector takes/],
    ];
    for (const [input, message] of attempts) {
      assert.throws(() => setBotNotifyConfig(BOT_ID, input, deps), (e) => message.test(e.message) && !e.message.includes(SECRET_BODY));
    }
    assert.ok(!existsSync(deps.configFile), "nothing was written");
  });

  it("an entry with a secret that is not a routine's is dropped on load, as a bad grokbot one is", () => {
    const cfg = parseNotifyConfig(JSON.stringify({ bots: { A: { type: "openbot", url: OPENBOT_URL, secret: "short" }, B: { type: "OpenBot", url: OPENBOT_URL, secret: OPENBOT_SECRET } } }));
    assert.deepEqual(Object.keys(cfg.bots), ["B"]);
    assert.deepEqual(cfg.bots.B, { type: "openbot", url: OPENBOT_URL, secret: OPENBOT_SECRET });
  });

  it("switching a bot's connector replaces its whole entry; grokbot stays as it was saved, with no type", () => {
    const deps = tmpDeps();
    setBotNotifyConfig(BOT_ID, { url: OPENBOT_URL, key: OPENBOT_SECRET, connector: "openbot" }, deps);
    setBotNotifyConfig(BOT_ID, { url: WEBHOOK_URL, key: "Authorization: Bearer topsecret" }, deps);
    const now = findBotConfig(readNotifyConfig(deps), BOT_ID);
    assert.deepEqual(now, { type: "grokbot", url: WEBHOOK_URL, key: "Bearer topsecret", header: "Authorization" });
    assert.equal("secret" in now, false);
    // Raw on purpose: only the file shows that a grokbot entry is still saved without a `type`.
    assert.equal("type" in JSON.parse(readFileSync(deps.configFile, "utf8")).bots[BOT_ID], false);
    assert.equal(describeBotConfig(BOT_ID, now).keySet, true);
  });
});

describe("setup actions with the openbot connector", () => {
  const savedWith = (actions, input = {}) => actions.save({ name: "CoreBot", url: OPENBOT_URL, key: OPENBOT_SECRET, connector: "openbot", ...input });

  it("save stores an openbot entry and answers without the secret; a bot's page starts on its own connector", () => {
    const deps = tmpDeps();
    deps.botsFile = path.join(deps.dir, "bots.json");
    const actions = createSetupActions({ bot: BOT_ID }, deps);
    assert.equal(actions.pageConnector(), "grokbot", "no entry yet");
    const saved = savedWith(actions);
    assert.deepEqual(saved, { bot: BOT_ID, name: "CoreBot", connector: "openbot", urlHost: "openbot.example.com", secretSet: true, eventType: "grokbot-dispatcher.wake.v1" });
    assert.ok(!JSON.stringify(saved).includes(SECRET_BODY));
    assert.deepEqual(findBotConfig(readNotifyConfig(deps), BOT_ID), { type: "openbot", url: OPENBOT_URL, secret: OPENBOT_SECRET });
    assert.equal(actions.pageConnector(), "openbot", "the bot's own");
    // A save that names no connector keeps the bot's.
    const again = actions.save({ url: OPENBOT_URL, key: OTHER_OPENBOT_SECRET });
    assert.equal(again.connector, "openbot");
    assert.equal(findBotConfig(readNotifyConfig(deps), BOT_ID).secret, OTHER_OPENBOT_SECRET);
  });

  it("an empty connector from a request names none: the bot keeps its own", () => {
    const deps = tmpDeps();
    deps.botsFile = path.join(deps.dir, "bots.json");
    const actions = createSetupActions({ bot: BOT_ID }, deps);
    actions.save({ name: "CoreBot", url: OPENBOT_URL, key: OPENBOT_SECRET, connector: "openbot" });
    const again = actions.save({ url: OPENBOT_URL, key: OTHER_OPENBOT_SECRET, connector: "" });
    assert.equal(again.connector, "openbot");
    assert.equal(findBotConfig(readNotifyConfig(deps), BOT_ID).secret, OTHER_OPENBOT_SECRET);
  });

  it("a --header (Grok Bot's) fixes the connector to grokbot: OpenBot can't be chosen and silently lose it", () => {
    const deps = tmpDeps();
    deps.botsFile = path.join(deps.dir, "bots.json");
    const actions = createSetupActions({ bot: BOT_ID, header: "X-Routine-Key" }, deps);
    assert.equal(actions.fixedConnector(), "grokbot");
    const saved = actions.save({ name: "CoreBot", url: WEBHOOK_URL, key: "k", connector: "openbot" });
    assert.equal(saved.header, "X-Routine-Key");
    assert.equal(findBotConfig(readNotifyConfig(deps), BOT_ID).header, "X-Routine-Key");
  });

  it("a bot whose connector can't be set up here still gets a page and a save (grokbot, or the page's choice)", () => {
    const deps = tmpDeps();
    deps.botsFile = path.join(deps.dir, "bots.json");
    const off = registerNotifier({ type: "fake-room", wakeVersions: [1], normalizeConfig: (r) => ({ target: String(r.target) }), describe: () => ({}), deliver: async () => ({ ok: true }) });
    try {
      writeFileSync(deps.configFile, JSON.stringify({ bots: { [BOT_ID]: { type: "fake-room", target: "room" } } }));
      const actions = createSetupActions({ bot: BOT_ID }, deps);
      assert.equal(actions.pageConnector(), "grokbot");
      assert.equal(actions.save({ name: "CoreBot", url: OPENBOT_URL, key: OPENBOT_SECRET, connector: "openbot" }).connector, "openbot");
    } finally {
      off();
    }
  });

  it("--connector fixes the connector: the page's choice cannot change it", () => {
    const deps = tmpDeps();
    deps.botsFile = path.join(deps.dir, "bots.json");
    const actions = createSetupActions({ bot: BOT_ID, connector: "openbot" }, deps);
    assert.equal(actions.fixedConnector(), "openbot");
    assert.equal(actions.pageConnector(), "openbot");
    assert.equal(actions.save({ name: "CoreBot", url: OPENBOT_URL, key: OPENBOT_SECRET, connector: "grokbot" }).connector, "openbot");
    assert.equal(createSetupActions({ bot: BOT_ID }, deps).fixedConnector(), null);
  });

  it("a Grok Bot save answers exactly as before (no connector field) and keeps the bot's header", () => {
    const deps = tmpDeps();
    deps.botsFile = path.join(deps.dir, "bots.json");
    writeFileSync(deps.configFile, JSON.stringify({ bots: { [BOT_ID]: { url: WEBHOOK_URL, key: "old", header: "X-Routine-Key" } } }));
    const saved = createSetupActions({ bot: BOT_ID }, deps).save({ name: "CoreBot", url: WEBHOOK_URL, key: "new-value" });
    assert.deepEqual(saved, { bot: BOT_ID, name: "CoreBot", urlHost: "hooks.example.com", header: "X-Routine-Key", keySet: true });
  });

  it("a bad secret is refused without saving and without saying the value", () => {
    const deps = tmpDeps();
    deps.botsFile = path.join(deps.dir, "bots.json");
    const actions = createSetupActions({ bot: BOT_ID }, deps);
    assert.throws(() => savedWith(actions, { key: `${OPENBOT_SECRET}!` }), (e) => /signing secret/.test(e.message) && !e.message.includes(SECRET_BODY));
    assert.ok(!existsSync(deps.configFile));
  });

  it("Send test signs a test wake with the typed values and saves nothing", async () => {
    const deps = tmpDeps();
    const seen = [];
    const fetch = async (url, init) => (seen.push({ url, init }), { ok: true, status: 202 });
    const actions = createSetupActions({ bot: BOT_ID }, deps);
    const out = await actions.sendTest({ url: OPENBOT_URL, key: OPENBOT_SECRET, connector: "openbot" }, { fetch, now: () => Date.parse("2026-10-30T09:00:00Z") });
    assert.deepEqual(out, { ok: true, message: "Delivered — HTTP 202" });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, OPENBOT_URL);
    assert.equal(seen[0].init.headers["x-openbot-timestamp"], String(Date.parse("2026-10-30T09:00:00Z") / 1000));
    assert.match(seen[0].init.headers["x-openbot-signature"], /^sha256=[0-9a-f]{64}$/);
    const sent = JSON.parse(seen[0].init.body.toString("utf8"));
    assert.equal(sent.type, "grokbot-dispatcher.wake.v1");
    assert.equal(sent.data.status, "test");
    assert.ok(!existsSync(deps.configFile));
  });

  it("Send test explains a refused signature, a missing route and an offline host, and never the secret", async () => {
    const deps = tmpDeps();
    const actions = createSetupActions({ bot: BOT_ID }, deps);
    const say = async (status) => (await actions.sendTest({ url: OPENBOT_URL, key: OPENBOT_SECRET, connector: "openbot" }, { fetch: async () => ({ ok: false, status }) }));
    assert.match((await say(401)).message, /secret is wrong, or .*clock/);
    assert.match((await say(404)).message, /doesn't know this URL/);
    assert.match((await say(503)).message, /offline or busy/);
    const slow = async () => { throw Object.assign(new Error("slow"), { name: "TimeoutError" }); };
    assert.match((await actions.sendTest({ url: OPENBOT_URL, key: OPENBOT_SECRET, connector: "openbot" }, { fetch: slow, deliverTimeoutMs: 10_000 })).message, /^The URL did not answer within 10 s$/);
    const down = async () => { throw new Error("down"); };
    assert.equal((await actions.sendTest({ url: OPENBOT_URL, key: OPENBOT_SECRET, connector: "openbot" }, { fetch: down })).message, "The URL could not be reached");
    const bad = await actions.sendTest({ url: OPENBOT_URL, key: `${OPENBOT_SECRET}!`, connector: "openbot" }, { fetch: async () => assert.fail("not sent") });
    assert.equal(bad.ok, false);
    assert.ok(!bad.message.includes(SECRET_BODY));
  });
});

describe("setup page for each connector", () => {
  it("offers both connectors, Grok Bot first, with each one's words in its option", () => {
    const html = renderPage({ csrfCookie: "c" });
    const options = [...html.matchAll(/<option value="([a-z]+)"([^>]*)>([^<]+)<\/option>/g)];
    assert.deepEqual(options.map((m) => [m[1], m[3]]), [["grokbot", "Grok Bot"], ["openbot", "OpenBot"]]);
    assert.match(options[0][2], /selected/);
    assert.match(options[1][2], /data-secret-label="Signing secret"[^>]*data-placeholder="whsec_…"/);
    assert.match(html, /<label for="key" id="key-label">Webhook key<\/label>/);
    assert.match(html, /<select id="connector" name="connector">/);
  });

  it("starts on the connector given, and with --connector shows only it, locked", () => {
    const open = renderPage({ bot: BOT_ID, botName: "CoreBot", csrfCookie: "c", connector: "openbot" });
    assert.match(open, /<label for="key" id="key-label">Signing secret<\/label>/);
    assert.match(open, /placeholder="whsec_…"/);
    assert.match(open, /<option value="openbot"[^>]*selected>/);
    assert.match(open, /<option value="grokbot"/);
    const fixed = renderPage({ bot: BOT_ID, botName: "CoreBot", csrfCookie: "c", connector: "openbot", connectorFixed: true });
    assert.match(fixed, /<select id="connector" name="connector" disabled>/);
    assert.ok(!/<option value="grokbot"/.test(fixed));
    assert.match(fixed, /id="paste-hint" class="hint">Paste the OpenBot routine&#39;s Webhook URL and its signing secret/);
  });

  it("the Config tab's form has the choice too, and with --connector it shows the fixed one, locked, with its words", () => {
    const status = renderStatusPage({ csrfCookie: "c" });
    assert.match(status, /<select id="connector" name="connector">/);
    assert.match(status, /<label for="key" id="key-label">Webhook key<\/label>/);
    const fixed = renderStatusPage({ csrfCookie: "c", connector: "openbot", connectorFixed: true });
    assert.match(fixed, /<select id="connector" name="connector" disabled><option value="openbot"/);
    assert.ok(!/<option value="grokbot"/.test(fixed));
    assert.match(fixed, /<label for="key" id="key-label">Signing secret<\/label>/);
    assert.match(fixed, /placeholder="whsec_…"/);
    assert.match(fixed, /id="paste-hint" class="hint">Paste the OpenBot routine/);
    for (const html of [status, renderPage({ csrfCookie: "c", connector: "openbot" })]) {
      assert.ok(!/<script(?![^>]*\bsrc=)/.test(html));
      assert.ok(!/<style|\sstyle=|\son[a-z]+=/i.test(html));
    }
  });
});

/** An <option> as the page's script sees it. */
const option = (value, attrs) => ({ value, getAttribute: (k) => attrs[k] ?? null });
const OPTIONS = [
  option("grokbot", { "data-secret-label": "Webhook key", "data-placeholder": "Authorization: Bearer …", "data-hint": "Paste the header.", "data-saved-text": "key set ✓" }),
  option("openbot", { "data-secret-label": "Signing secret", "data-placeholder": "whsec_…", "data-hint": "Paste the secret.", "data-saved-text": "signing secret set ✓" }),
];

/** A fake page whose connector choice is wired, and whose POST bodies are kept. */
function pageWithChoice(answer) {
  const bodies = [];
  const page = fakePage({ mode: "setup", answer });
  const inner = page.env.fetch;
  page.env.fetch = async (url, opts) => {
    if (opts?.body) bodies.push({ url, body: JSON.parse(opts.body) });
    return inner(url, opts);
  };
  const select = page.el("connector");
  select.options = OPTIONS;
  select.selectedIndex = 0;
  select.value = "grokbot";
  runPage(page);
  const choose = (i) => {
    select.selectedIndex = i;
    select.value = OPTIONS[i].value;
    select.fire("change");
  };
  return { page, bodies, choose };
}

describe("setup page script with the connector choice", () => {
  it("reads a connector's words from its option", () => {
    assert.deepEqual(connectorTexts(OPTIONS[1]), { secretLabel: "Signing secret", placeholder: "whsec_…", hint: "Paste the secret.", savedText: "signing secret set ✓" });
    assert.equal(connectorTexts(null), null);
    assert.equal(connectorTexts({}), null);
  });

  it("choosing a connector swaps the key's label, placeholder and the hint, and drops a pasted key", () => {
    const { page, choose } = pageWithChoice(() => ({}));
    page.el("key").value = OPENBOT_SECRET;
    page.el("test-result").hidden = false;
    choose(1);
    assert.equal(page.el("key-label").textContent, "Signing secret");
    assert.equal(page.el("key").attrs.placeholder, "whsec_…");
    assert.equal(page.el("paste-hint").textContent, "Paste the secret.");
    assert.equal(page.el("key").value, "", "a key typed for the other connector is not kept");
    assert.equal(page.el("test-result").hidden, true);
    choose(0);
    assert.equal(page.el("key-label").textContent, "Webhook key");
  });

  it("Save and Send test carry the connector, and Saved says what was kept", async () => {
    const { page, bodies, choose } = pageWithChoice((url) => (url === "/api/save" ? { ok: true, saved: { bot: BOT_ID, name: "CoreBot", urlHost: "openbot.example.com", connector: "openbot" } } : { ok: true, tested: { ok: true, message: "Delivered — HTTP 202" } }));
    choose(1);
    page.el("url").value = OPENBOT_URL;
    page.el("key").value = OPENBOT_SECRET;
    page.el("test").fire("click");
    await page.settle();
    page.el("setup").fire("submit");
    await page.settle();
    assert.deepEqual(bodies.map((b) => [b.url, b.body.connector]), [["/api/send-test", "openbot"], ["/api/save", "openbot"]]);
    assert.equal(page.el("done-key-label").textContent, "Signing secret");
    assert.equal(page.el("done-key").textContent, "signing secret set ✓");
    assert.equal(page.el("key").value, "", "the secret is cleared once saved");
  });

  it("each bot opens on its own connector, or the default: never the one the last bot left selected", async () => {
    const page = fakePage({ mode: "status", answer: (url) => (url === "/api/status" ? { ok: true, status: { watcher: {}, backends: [], bots: [] } } : { ok: true, threads: [], counts: { active: 0, settled: 0 }, facets: {}, total: 0 }) });
    const select = page.el("connector");
    select.options = OPTIONS;
    select.selectedIndex = 0;
    select.value = "grokbot";
    runPage(page);
    await page.settle();
    // A bot's "Set up" button (its connector in data-connector), then the new-bot field (no connector).
    const setupButton = (connector) => ({ target: { closest: () => ({ getAttribute: (k) => ({ "data-bot": BOT_ID, "data-name": "CoreBot", "data-connector": connector })[k] ?? null }) } });
    page.el("status-bots").fire("click", setupButton("openbot"));
    assert.equal(select.selectedIndex, 1, "a bot with openbot opens on it");
    assert.equal(page.el("key-label").textContent, "Signing secret");
    page.el("new-bot-id").value = BOT_ID;
    page.el("new-bot-name").value = "KitBot";
    page.el("new-bot-setup").fire("click");
    assert.equal(select.selectedIndex, 0, "a bot with no connector of its own is on the default again");
    assert.equal(page.el("key-label").textContent, "Webhook key");
    assert.equal(page.el("paste-hint").textContent, "Paste the header.");
  });

  it("Saved says what was kept for the connector that was submitted, even if the choice is changed meanwhile", async () => {
    let answerSave;
    const saving = new Promise((r) => (answerSave = r));
    const { page, choose } = pageWithChoice((url) => (url === "/api/save" ? saving : {}));
    choose(1);
    page.el("url").value = OPENBOT_URL;
    page.el("key").value = OPENBOT_SECRET;
    page.el("setup").fire("submit");
    choose(0);
    answerSave({ ok: true, saved: { bot: BOT_ID, name: "CoreBot", urlHost: "openbot.example.com", connector: "openbot" } });
    await page.settle();
    assert.equal(page.el("done-key-label").textContent, "Signing secret");
    assert.equal(page.el("done-key").textContent, "signing secret set ✓");
  });

  it("changing the connector drops the answer of a test still on its way", async () => {
    let answerTest;
    const testing = new Promise((r) => (answerTest = r));
    const { page, choose } = pageWithChoice((url) => (url === "/api/send-test" ? testing : {}));
    page.el("url").value = WEBHOOK_URL;
    page.el("key").value = "Bearer x";
    page.el("test").fire("click");
    choose(1);
    answerTest({ ok: true, tested: { ok: false, message: "The webhook key was rejected (HTTP 401)" } });
    await page.settle();
    assert.equal(page.el("test-result").hidden, true, "the Grok Bot test's answer is not shown under the OpenBot form");
    assert.equal(page.el("test").disabled, false);
  });

  it("a new bot typed with the id of a listed OpenBot bot opens on OpenBot, not the default", async () => {
    const page = fakePage({ mode: "status", answer: (url) => (url === "/api/status" ? { ok: true, status: { watcher: {}, backends: [], bots: [{ bot: BOT_ID, name: "CoreBot", connector: "openbot", urlHost: "openbot.example.com", secretSet: true }] } } : { ok: true, threads: [], counts: { active: 0, settled: 0 }, facets: {}, total: 0 }) });
    const select = page.el("connector");
    select.options = OPTIONS;
    select.selectedIndex = 0;
    runPage(page);
    await page.settle();
    page.el("new-bot-id").value = BOT_ID.toUpperCase();
    page.el("new-bot-name").value = "CoreBot";
    page.el("new-bot-setup").fire("click");
    assert.equal(select.options[select.selectedIndex].value, "openbot");
  });

  it("a Config tab bot is opened on the connector it has", async () => {
    const page = fakePage({ mode: "status", answer: (url) => (url === "/api/status" ? { ok: true, status: { watcher: {}, backends: [], bots: [{ bot: BOT_ID, name: "CoreBot", connector: "openbot", urlHost: "openbot.example.com", secretSet: true }] } } : { ok: true, threads: [], counts: { active: 0, settled: 0 }, facets: {}, total: 0 }) });
    const select = page.el("connector");
    select.options = OPTIONS;
    select.selectedIndex = 0;
    runPage(page);
    await page.settle();
    assert.match(page.el("status-bots").innerHTML, /openbot · openbot\.example\.com · signing secret set/);
    assert.match(page.el("status-bots").innerHTML, /data-connector="openbot"/);
  });
});

/** The server on a fixed clock with a fake `deliver`, as a page's real requests reach it. */
async function withServer(run, { connector = null } = {}) {
  const { dir, ...deps } = tmpDeps();
  deps.botsFile = path.join(dir, "bots.json");
  const clock = fakeClock();
  const logs = [];
  const delivered = [];
  const srv = createSetupServer(
    { bot: BOT_ID, actions: createSetupActions({ bot: BOT_ID, connector }, deps), log: (event, fields) => logs.push({ event, ...fields }) },
    { now: clock.now, timers: clock.timers, deliver: async (wake, entry) => (delivered.push({ wake, entry }), { ok: true, status: 202 }) },
  );
  const info = await srv.start();
  const base = `http://127.0.0.1:${info.port}`;
  try {
    const first = await fetch(info.url, { redirect: "manual" });
    const cookies = cookiesFrom(first);
    const csrf = cookies.find((c) => c.startsWith("gd_csrf_")).split("=")[1];
    const post = (route, body) => fetch(`${base}${route}`, { method: "POST", headers: { Origin: base, "Content-Type": "application/json", Cookie: cookies.join("; "), "X-CSRF-Token": csrf }, body: JSON.stringify(body) });
    const page = async () => (await fetch(`${base}/`, { headers: { Cookie: cookies.join("; ") } })).text();
    await run({ post, page, deps, logs, delivered });
  } finally {
    await srv.close("test");
  }
}

describe("setup server with the openbot connector", () => {
  it("saves an openbot entry from the page's JSON; the answer, the log and the page never hold the secret", async () => {
    await withServer(async ({ post, page, deps, logs }) => {
      const res = await post("/api/save", { name: "CoreBot", url: OPENBOT_URL, key: OPENBOT_SECRET, connector: "openbot" });
      const text = await res.text();
      assert.equal(res.status, 200);
      assert.deepEqual(JSON.parse(text).saved, { bot: BOT_ID, name: "CoreBot", connector: "openbot", urlHost: "openbot.example.com", secretSet: true, eventType: "grokbot-dispatcher.wake.v1" });
      assert.deepEqual(findBotConfig(readNotifyConfig(deps), BOT_ID), { type: "openbot", url: OPENBOT_URL, secret: OPENBOT_SECRET });
      assert.ok(!text.includes(SECRET_BODY));
      assert.ok(!JSON.stringify(logs).includes(SECRET_BODY));
      assert.deepEqual(logs.find((l) => l.event === "setup-ui-saved"), { event: "setup-ui-saved", bot: BOT_ID, connector: "openbot", urlHost: "openbot.example.com" });
      assert.ok(!(await page()).includes(SECRET_BODY));
    });
  });

  it("a wrong secret is a 400 that does not echo it, and nothing is saved", async () => {
    await withServer(async ({ post, deps, logs }) => {
      const res = await post("/api/save", { name: "CoreBot", url: OPENBOT_URL, key: `${OPENBOT_SECRET}!`, connector: "openbot" });
      const text = await res.text();
      assert.equal(res.status, 400);
      assert.match(JSON.parse(text).error, /signing secret/);
      assert.ok(!text.includes(SECRET_BODY) && !JSON.stringify(logs).includes(SECRET_BODY));
      assert.ok(!existsSync(deps.configFile));
    });
  });

  it("Send test goes through the chosen connector with the typed values", async () => {
    await withServer(async ({ post, delivered, deps }) => {
      const res = await post("/api/send-test", { url: OPENBOT_URL, key: OPENBOT_SECRET, connector: "openbot" });
      assert.deepEqual((await res.json()).tested, { ok: true, message: "Delivered — HTTP 202" });
      assert.deepEqual(delivered[0].entry, { url: OPENBOT_URL, secret: OPENBOT_SECRET });
      assert.ok(!existsSync(deps.configFile));
    });
  });

  it("a page started with --connector ignores the page's own choice", async () => {
    await withServer(async ({ post, page, deps }) => {
      const html = await page();
      assert.match(html, /<select id="connector" name="connector" disabled>/);
      await post("/api/save", { name: "CoreBot", url: OPENBOT_URL, key: OPENBOT_SECRET, connector: "grokbot" });
      assert.equal(findBotConfig(readNotifyConfig(deps), BOT_ID).type, "openbot");
    }, { connector: "openbot" });
  });

  it("a Grok Bot save is unchanged by the choice existing", async () => {
    await withServer(async ({ post, deps }) => {
      const key = makeKey();
      const res = await post("/api/save", { name: "CoreBot", url: WEBHOOK_URL, key: `Authorization: ${key}` });
      assert.deepEqual((await res.json()).saved, { bot: BOT_ID, name: "CoreBot", urlHost: "hooks.example.com", header: "Authorization", keySet: true });
      assert.deepEqual(findBotConfig(readNotifyConfig(deps), BOT_ID), { type: "grokbot", url: WEBHOOK_URL, key, header: "Authorization" });
    });
  });
});

describe("setup ui --connector", () => {
  it("is checked before a page is started, and a header is for grokbot only", async () => {
    await assert.rejects(() => launchSetupUi({ connector: "nope" }), /--connector takes/);
    await assert.rejects(() => launchSetupUi({ connector: "openbot", header: "X-Key" }), /--header is for the grokbot connector/);
    await assert.rejects(() => launchSetupUi({ header: "bad header" }), /Invalid header name/);
  });
});

describe("notify set --connector (the real CLI, secret piped in)", () => {
  function cli(home, args, input) {
    const r = spawnSync(process.execPath, [path.join(ROOT, "bin", "grokbot-dispatcher.mjs"), ...args], { encoding: "utf8", env: cliEnv(home), input });
    return { ...r, json: r.stdout.trim() ? JSON.parse(r.stdout) : null };
  }
  const homeDir = () => mkdtempSync(path.join(tmpdir(), "gd-openbot-cli-"));

  it("saves an openbot entry; stdout and stderr never show the secret; list shows the connector", () => {
    const home = homeDir();
    const set = cli(home, ["notify", "set", "--bot", BOT_ID, "--connector", "openbot"], `${OPENBOT_URL}\n${OPENBOT_SECRET}\n`);
    assert.equal(set.status, 0, set.stderr);
    assert.equal(set.json.ok, true);
    assert.equal(set.json.connector, "openbot");
    assert.equal(set.json.secretSet, true);
    const configFile = path.join(home, ".grokbot-dispatcher", "notify.json");
    assert.deepEqual(findBotConfig(readNotifyConfig({ configFile }), BOT_ID), { type: "openbot", url: OPENBOT_URL, secret: OPENBOT_SECRET });
    const list = cli(home, ["notify", "list"]);
    assert.deepEqual(list.json.bots.map((b) => [b.connector, b.urlHost, b.secretSet]), [["openbot", "openbot.example.com", true]]);
    for (const out of [set, list]) assert.ok(!(out.stdout + out.stderr).includes(SECRET_BODY));
  });

  it("without --connector, a bot keeps the connector it has: a new secret for an openbot bot is saved as one", () => {
    const home = homeDir();
    const configFile = path.join(home, ".grokbot-dispatcher", "notify.json");
    assert.equal(cli(home, ["notify", "set", "--bot", BOT_ID, "--connector", "openbot"], `${OPENBOT_URL}\n${OPENBOT_SECRET}\n`).json.ok, true);
    const again = cli(home, ["notify", "set", "--bot", BOT_ID], `${OPENBOT_URL}\n${OTHER_OPENBOT_SECRET}\n`);
    assert.equal(again.json.ok, true, again.stderr);
    assert.equal(again.json.connector, "openbot");
    assert.deepEqual(findBotConfig(readNotifyConfig({ configFile }), BOT_ID), { type: "openbot", url: OPENBOT_URL, secret: OTHER_OPENBOT_SECRET });
    // A --header, or --connector grokbot, is what moves it to Grok Bot.
    const grok = cli(home, ["notify", "set", "--bot", BOT_ID, "--header", "X-Key"], `${WEBHOOK_URL}\nX-Key: topsecret\n`);
    assert.equal(grok.json.connector, "grokbot");
    assert.deepEqual(findBotConfig(readNotifyConfig({ configFile }), BOT_ID), { type: "grokbot", url: WEBHOOK_URL, key: "topsecret", header: "X-Key" });
    for (const out of [again, grok]) assert.ok(!(out.stdout + out.stderr).includes(SECRET_BODY));
  });

  it("a new key for a Grok Bot bot goes in Authorization unless --header says otherwise, as before", () => {
    const home = homeDir();
    const configFile = path.join(home, ".grokbot-dispatcher", "notify.json");
    assert.equal(cli(home, ["notify", "set", "--bot", BOT_ID, "--header", "X-Key"], `${WEBHOOK_URL}\nX-Key: first\n`).json.ok, true);
    const again = cli(home, ["notify", "set", "--bot", BOT_ID], `${WEBHOOK_URL}\nAuthorization: Bearer second\n`);
    assert.equal(again.json.ok, true, again.stderr);
    assert.equal(again.json.header, "Authorization");
    assert.deepEqual(findBotConfig(readNotifyConfig({ configFile }), BOT_ID), { type: "grokbot", url: WEBHOOK_URL, key: "Bearer second", header: "Authorization" });
  });

  it("refuses the secret as an argument, an unknown connector and a header with openbot, before reading anything", () => {
    const home = homeDir();
    const asArg = cli(home, ["notify", "set", "--bot", BOT_ID, "--connector", "openbot", "--key", OPENBOT_SECRET]);
    assert.equal(asArg.json.ok, false);
    assert.ok(!(asArg.stdout + asArg.stderr).includes(SECRET_BODY));
    assert.match(cli(home, ["notify", "set", "--bot", BOT_ID, "--connector", "nope"], "").json.error, /--connector takes: grokbot, openbot/);
    assert.match(cli(home, ["notify", "set", "--bot", BOT_ID, "--connector", "openbot", "--header", "X-Key"], "").json.error, /--header is for the grokbot connector/);
    assert.ok(!existsSync(path.join(home, ".grokbot-dispatcher", "notify.json")));
  });

  it("a wrong secret is refused without echoing it; the default connector is still grokbot", () => {
    const home = homeDir();
    const bad = cli(home, ["notify", "set", "--bot", BOT_ID, "--connector", "openbot"], `${OPENBOT_URL}\n${OPENBOT_SECRET}!\n`);
    assert.equal(bad.json.ok, false);
    assert.match(bad.json.error, /signing secret/);
    assert.ok(!(bad.stdout + bad.stderr).includes(SECRET_BODY));
    const grok = cli(home, ["notify", "set", "--bot", BOT_ID], `${WEBHOOK_URL}\nAuthorization: Bearer topsecret\n`);
    assert.equal(grok.json.ok, true);
    assert.equal(grok.json.connector, "grokbot");
    assert.equal(grok.json.header, "Authorization");
  });
});
