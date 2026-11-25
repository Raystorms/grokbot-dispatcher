import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describeBotConfig, findBotConfig, parseNotifyConfig, setBotNotifyConfig } from "../lib/state/notify-config.js";
import { deliverWake } from "../lib/notify-send.js";
import { buildNotifyPayload, wakeTitle } from "../lib/wake/payload.js";
import { deriveNotifyState } from "../lib/wake/derive.js";
import { connectorType, DEFAULT_CONNECTOR, getNotifier, knownConnectors, registerNotifier } from "../lib/notifiers/index.js";
import { grokbotNotifier } from "../lib/notifiers/grokbot.js";
import { toWake, WAKE_FORMAT_VERSION } from "../lib/wake/format.js";
import { wakeHints, withHints } from "../lib/wake/hints.js";
import { createWatcherCore, MAX_RESENDS, RESEND_EVERY_MS, RESEND_FIRST_MS } from "../lib/watcher/core/index.js";
import { codeDirs } from "../lib/watcher/supervisor.js";
import { runNotifyCommand } from "../lib/cli/commands/notify.js";
import { withHome } from "./cli-env.js";

const noSleep = { sleep: async () => {}, retryDelaysMs: [1, 1] };
/** notify.json as saved before connectors existed: no `type` anywhere. */
const PRE_CONNECTOR_CONFIG = JSON.stringify({
  bots: { CoreBot: { url: "https://hooks.example/routine/abc?t=1", key: "Authorization: Bearer xyz" } },
  userName: "Alex",
});

/** A connector that records what it gets and answers from `results` in turn. */
function fakeConnector(type, results, extra = {}) {
  const calls = [];
  const notifier = {
    type,
    wakeVersions: [1],
    normalizeConfig: (raw) => ({ target: String(raw.target) }),
    describe: (cfg) => ({ target: cfg.target }),
    deliver: async (wake, config) => {
      calls.push({ wake, config });
      const r = results[Math.min(calls.length - 1, results.length - 1)];
      if (r instanceof Error) throw r;
      return r;
    },
    ...extra,
  };
  return { notifier, calls };
}

describe("wakeTitle", () => {
  it("returns null for non-string titles", () => {
    assert.equal(wakeTitle(null), null);
    assert.equal(wakeTitle(undefined), null);
    assert.equal(wakeTitle(42), null);
  });

  it("passes short titles through unchanged", () => {
    assert.equal(wakeTitle("hello"), "hello");
    assert.equal(wakeTitle(""), "");
  });

  it("clips titles longer than 300 characters and avoids splitting a surrogate pair", () => {
    const long = "a".repeat(301);
    const clipped = wakeTitle(long);
    assert.equal(clipped.length, 300);
    // A high surrogate at position 299 is removed so the string stays valid.
    const withSurrogate = "a".repeat(299) + "😀"; // emoji (2 code units)
    const clippedSurrogate = wakeTitle(withSurrogate);
    assert.ok(clippedSurrogate.length <= 300);
    assert.ok(!clippedSurrogate.endsWith("\uD83D"), "no dangling high surrogate");
  });
});

describe("wake format", () => {
  it("is version 1 and keeps the version on the envelope, not in the payload", () => {
    assert.equal(WAKE_FORMAT_VERSION, 1);
    const payload = { bot: "CoreBot", status: "completed" };
    const wake = toWake(payload);
    assert.deepEqual(wake, { version: 1, payload: { ...payload, ...wakeHints(payload) } });
    assert.deepEqual(payload, { bot: "CoreBot", status: "completed" }, "the caller's payload is not changed");
    assert.equal("version" in wake.payload, false);
  });
});

describe("notifier contract", () => {
  it("hands a connector the wake and that bot's normalized config, and reports delivery", async () => {
    const { notifier, calls } = fakeConnector("fake-ok", [{ ok: true, status: 202 }]);
    const off = registerNotifier(notifier);
    try {
      const cfg = parseNotifyConfig(JSON.stringify({ bots: { Lead: { type: "Fake-OK", target: "room-1" } } }));
      assert.deepEqual(cfg.bots.Lead, { type: "fake-ok", target: "room-1" });
      const res = await deliverWake(cfg.bots.Lead, toWake({ status: "completed" }), noSleep);
      assert.deepEqual(res, { ok: true, status: 202, attempts: 1 });
      assert.deepEqual(calls[0].wake, { version: 1, payload: { status: "completed", ...wakeHints({ status: "completed" }) } });
      assert.deepEqual(calls[0].config, { type: "fake-ok", target: "room-1" });
      assert.deepEqual(describeBotConfig("Lead", cfg.bots.Lead), { bot: "Lead", configured: true, target: "room-1" });
    } finally {
      off();
    }
  });

  it("retries a retryable failure in the watcher's loop, not the connector's, then reports it failed", async () => {
    const { notifier, calls } = fakeConnector("fake-retry", [
      { ok: false, retryable: true, error: "busy" },
      { ok: false, retryable: true, status: 503, error: "HTTP 503" },
      { ok: false, retryable: true, status: 503, error: "HTTP 503" },
    ]);
    const off = registerNotifier(notifier);
    const slept = [];
    try {
      const res = await deliverWake({ type: "fake-retry" }, toWake({}), { sleep: async (ms) => slept.push(ms), retryDelaysMs: [7, 9] });
      assert.equal(calls.length, 3);
      assert.deepEqual(slept, [7, 9]);
      assert.deepEqual(res, { ok: false, status: 503, attempts: 3, error: "HTTP 503" });
    } finally {
      off();
    }
  });

  it("stops at a non-retryable failure and marks it permanent", async () => {
    const { notifier, calls } = fakeConnector("fake-perm", [{ ok: false, retryable: false, error: "rejected" }]);
    const off = registerNotifier(notifier);
    try {
      const res = await deliverWake({ type: "fake-perm" }, toWake({}), noSleep);
      assert.equal(calls.length, 1);
      assert.deepEqual(res, { ok: false, attempts: 1, error: "rejected", permanent: true });
    } finally {
      off();
    }
  });

  it("a throwing connector is a retryable failure whose message is never passed on", async () => {
    const { notifier, calls } = fakeConnector("fake-throw", [new Error("POST https://secret.example/?key=hunter2 failed")]);
    const off = registerNotifier(notifier);
    try {
      const res = await deliverWake({ type: "fake-throw" }, toWake({}), noSleep);
      assert.equal(calls.length, 3);
      assert.equal(res.ok, false);
      assert.equal(res.permanent, undefined);
      assert.equal(res.error, "connector error");
      assert.ok(!JSON.stringify(res).includes("hunter2"));
    } finally {
      off();
    }
  });

  it("never gives a connector a wake format it doesn't read", async () => {
    const { notifier, calls } = fakeConnector("fake-v1", [{ ok: true }]);
    const off = registerNotifier(notifier);
    try {
      const res = await deliverWake({ type: "fake-v1" }, toWake({}, 2), noSleep);
      assert.equal(calls.length, 0);
      assert.equal(res.permanent, true);
      assert.match(res.error, /does not read wake format v2/);
    } finally {
      off();
    }
  });

  it("checks a connector's shape when it is registered", () => {
    assert.throws(() => registerNotifier({ type: "half", wakeVersions: [1], deliver: async () => ({ ok: true }) }), /needs/);
    assert.throws(() => registerNotifier({ ...grokbotNotifier, type: "Upper" }), /lower-case/);
    assert.throws(() => registerNotifier(grokbotNotifier), /already registered/);
    assert.deepEqual(knownConnectors(), ["grokbot", "openbot"], "only the built-in connectors after the tests unregistered theirs");
  });
});

describe("default connector: grokbot", () => {
  it("an entry without a type (or a blank one) is grokbot", () => {
    assert.equal(DEFAULT_CONNECTOR, "grokbot");
    assert.equal(connectorType({ url: "https://x" }), "grokbot");
    assert.equal(connectorType({ type: null }), "grokbot");
    assert.equal(connectorType({ type: " " }), "grokbot");
    assert.equal(connectorType({ type: "GrokBot" }), "grokbot");
    assert.equal(getNotifier("grokbot"), grokbotNotifier);
    const cfg = parseNotifyConfig(PRE_CONNECTOR_CONFIG);
    assert.deepEqual(cfg.bots.CoreBot, { type: "grokbot", url: "https://hooks.example/routine/abc?t=1", key: "Bearer xyz", header: "Authorization" });
    const explicit = parseNotifyConfig(JSON.stringify({ bots: { CoreBot: { type: "grokbot", url: "https://hooks.example/routine/abc?t=1", key: "Bearer xyz" } } }));
    assert.deepEqual(explicit.bots.CoreBot, cfg.bots.CoreBot);
  });

  it("notify set still saves an entry with no type, and describes it as before", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-notifiers-"));
    const deps = { configFile: path.join(dir, "notify.json"), secureSecretFile: () => {} };
    const out = setBotNotifyConfig("CoreBot", { url: "https://hooks.example/a", key: "Bearer k" }, deps);
    assert.deepEqual(out, { bot: "CoreBot", configured: true, urlHost: "hooks.example", header: "Authorization", keySet: true });
    // Raw read on purpose: the reader fills in the default type, so only the file shows that none was saved.
    assert.deepEqual(JSON.parse(readFileSync(deps.configFile, "utf8")).bots.CoreBot, { url: "https://hooks.example/a", key: "Bearer k", header: "Authorization" });
  });

  it("sends an existing config's Grok Bot payload exactly as before connectors", async () => {
    const entry = findBotConfig(parseNotifyConfig(PRE_CONNECTOR_CONFIG), "corebot");
    const live = {
      id: "th_1",
      projectId: "proj_1",
      title: "Fix bug",
      status: "completed",
      latestRunId: "run_1",
      latestRunCompletedAt: "2026-10-21T07:00:00.000Z",
      pendingRuntimeRequest: null,
    };
    const derived = deriveNotifyState(live, Date.parse("2026-10-21T07:01:00.000Z"));
    const payload = {
      ...buildNotifyPayload({ bot: "CoreBot", shellThread: live, derived, nowIso: "2026-10-21T07:01:00.000Z" }),
      usage: { at: "2026-10-21T07:01:00.000Z", self: null },
      resend: 2,
    };
    // The payload plus the hints every wake carries (lib/wake/hints.js).
    const expectedBody = JSON.stringify(withHints(payload));
    const sends = [];
    const fetch = async (url, init) => (sends.push({ url, init }), { ok: true, status: 200 });
    // The watcher's path: a wake through the registry.
    assert.deepEqual(await deliverWake(entry, toWake(payload), { ...noSleep, fetch }), { ok: true, status: 200, attempts: 1 });
    assert.equal(sends.length, 1);
    for (const { url, init } of sends) {
      assert.equal(url, "https://hooks.example/routine/abc?t=1");
      assert.equal(init.method, "POST");
      assert.deepEqual(init.headers, { "Content-Type": "application/json", Authorization: "Bearer xyz" });
      assert.equal(init.body, expectedBody);
      assert.ok(init.signal instanceof AbortSignal);
      assert.deepEqual(Object.keys(init).sort(), ["body", "headers", "method", "signal"]);
    }
    // `readNote` (a field added to v1) leads, so a receiver that cuts a long body's end still shows it.
    assert.deepEqual(Object.keys(JSON.parse(sends[0].init.body)), ["readNote", "bot", "threadId", "title", "projectId", "status", "reason", "at", "usage", "resend", "readNeeded", "readReason", "next"]);
  });

  it("keeps the old retry rules: 408/429/5xx and network errors retried, other HTTP errors permanent", async () => {
    const entry = findBotConfig(parseNotifyConfig(PRE_CONNECTOR_CONFIG), "CoreBot");
    for (const [status, calls, permanent] of [[408, 3, undefined], [429, 3, undefined], [500, 3, undefined], [404, 1, true], [401, 1, true]]) {
      let n = 0;
      const res = await deliverWake(entry, toWake({}), { ...noSleep, fetch: async () => (n++, { ok: false, status }) });
      assert.equal(n, calls, `HTTP ${status}`);
      assert.deepEqual(res, { ok: false, status, attempts: calls, error: `HTTP ${status}`, ...(permanent ? { permanent } : {}) });
    }
    const timeout = await deliverWake(entry, toWake({}), {
      ...noSleep,
      fetch: async () => {
        throw Object.assign(new Error("t"), { name: "TimeoutError" });
      },
    });
    assert.deepEqual(timeout, { ok: false, attempts: 3, error: "timeout" });
  });
});

describe("unknown connector type", () => {
  const RAW = JSON.stringify({
    bots: {
      Lead: { type: "webhook", url: "https://hooks.example/lead", key: "Bearer topsecret" },
      CoreBot: { url: "https://hooks.example/corebot", key: "Bearer k" },
    },
  });

  it("is kept as an error entry with no secret, and described as such", () => {
    const cfg = parseNotifyConfig(RAW);
    assert.deepEqual(cfg.bots.Lead, { type: "webhook", error: 'unknown connector type "webhook" (known: grokbot, openbot)' });
    const d = describeBotConfig("Lead", cfg.bots.Lead);
    assert.deepEqual(d, { bot: "Lead", configured: true, connector: "webhook", error: 'unknown connector type "webhook" (known: grokbot, openbot)' });
    assert.ok(!JSON.stringify(cfg.bots.Lead).includes("topsecret"));
    // Odd type values are shown safely, never throw.
    assert.match(parseNotifyConfig(JSON.stringify({ bots: { X: { type: 5 } } })).bots.X.error, /unknown connector type "number"/);
    assert.match(parseNotifyConfig(JSON.stringify({ bots: { X: { type: "a\"b\n" } } })).bots.X.error, /"a\?b\?"/);
  });

  it("fails delivery permanently without trying, and never reaches a network", async () => {
    let fetched = 0;
    const res = await deliverWake(parseNotifyConfig(RAW).bots.Lead, toWake({}), { ...noSleep, fetch: async () => (fetched++, { ok: true }) });
    assert.equal(fetched, 0);
    assert.deepEqual(res, { ok: false, attempts: 0, permanent: true, error: 'unknown connector type "webhook" (known: grokbot, openbot)' });
  });

  it("is logged by the watcher without crashing it or touching other bots", async () => {
    const at = "2026-10-21T08:00:00.000Z";
    const thread = (id) => ({ id, projectId: "p", title: id, status: "completed", latestRunId: `run_${id}`, latestRunCompletedAt: at, pendingRuntimeRequest: null });
    const state = { createdAt: "2026-10-21T07:00:00.000Z", threads: {} };
    const logs = [];
    const sends = [];
    const fetch = async (url, init) => (sends.push({ url, body: JSON.parse(init.body) }), { ok: true, status: 200 });
    const core = createWatcherCore({
      // Today's wake behaviour (every end at once, every unread wake re-sent); the `act` policy has its own tests.
      wakeDefaults: { wakePolicy: "all" },
      state,
      baseline: false,
      persist: () => {},
      readTracked: () => [{ bot: "Lead", threadId: "a" }, { bot: "CoreBot", threadId: "b" }],
      readConfig: () => parseNotifyConfig(RAW),
      post: (entry, payload) => deliverWake(entry, toWake(payload), { ...noSleep, fetch }),
      log: (event, fields) => logs.push({ event, ...fields }),
      now: () => Date.parse(at) + 60_000,
    });
    core.applyHttpSnapshot({ threads: [thread("a"), thread("b")] });
    await core.evaluate();
    await core.evaluate();
    assert.deepEqual(sends.map((s) => [s.url, s.body.bot, s.body.threadId]), [["https://hooks.example/corebot", "CoreBot", "b"]]);
    const failed = logs.filter((l) => l.event === "notify-failed");
    assert.equal(failed.length, 1, "not retried");
    assert.equal(failed[0].bot, "Lead");
    assert.equal(failed[0].permanent, true);
    assert.match(failed[0].error, /unknown connector type "webhook"/);
    assert.equal(state.threads.a.outcome, "rejected");
    assert.equal(state.threads.b.outcome, "notified");
  });

  it("stops re-sending a delivered wake once the bot's type turns unknown, after saying so once", async () => {
    const at = "2026-10-21T08:00:00.000Z";
    const state = { createdAt: "2026-10-21T07:00:00.000Z", threads: {} };
    const logs = [];
    const sends = [];
    let raw = JSON.stringify({ bots: { Lead: { url: "https://hooks.example/lead", key: "Bearer k" } } });
    let now = Date.parse(at) + 60_000;
    const fetch = async (url, init) => (sends.push(JSON.parse(init.body)), { ok: true, status: 200 });
    const core = createWatcherCore({
      // Today's wake behaviour (every end at once, every unread wake re-sent); the `act` policy has its own tests.
      wakeDefaults: { wakePolicy: "all" },
      state,
      baseline: false,
      persist: () => {},
      readTracked: () => [{ bot: "Lead", threadId: "a" }],
      readConfig: () => parseNotifyConfig(raw),
      post: (entry, payload) => deliverWake(entry, toWake(payload), { ...noSleep, fetch }),
      log: (event, fields) => logs.push({ event, ...fields }),
      now: () => now,
    });
    core.applyHttpSnapshot({ threads: [{ id: "a", projectId: "p", title: "a", status: "completed", latestRunId: "run_a", latestRunCompletedAt: at, pendingRuntimeRequest: null }] });
    await core.evaluate();
    assert.equal(sends.length, 1);
    assert.equal(state.threads.a.outcome, "notified");
    raw = JSON.stringify({ bots: { Lead: { type: "webhook", url: "https://hooks.example/lead", key: "Bearer k" } } });
    for (let i = 0; i < 3; i++) {
      now += RESEND_FIRST_MS + RESEND_EVERY_MS;
      await core.evaluate();
    }
    assert.equal(sends.length, 1, "nothing re-sent");
    const failed = logs.filter((l) => l.event === "notify-failed");
    assert.equal(failed.length, 1, "logged once");
    assert.deepEqual([failed[0].resend, failed[0].permanent], [1, true]);
    assert.match(failed[0].error, /unknown connector type "webhook"/);
    assert.equal(state.threads.a.resends, MAX_RESENDS);
    assert.equal(state.threads.a.lastResend, "rejected");
    assert.equal(state.threads.a.outcome, "notified", "the first delivery did land");
  });

  it("makes notify test fail clearly before anything is read from T3", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "gd-home-"));
    mkdirSync(path.join(home, ".grokbot-dispatcher"), { recursive: true });
    writeFileSync(path.join(home, ".grokbot-dispatcher", "notify.json"), RAW);
    await withHome(home, async () => {
      await assert.rejects(
        runNotifyCommand("test", { values: { bot: "Lead" }, flags: {} }),
        (e) => /Bot "Lead" can't be notified: unknown connector type "webhook" \(known: grokbot, openbot\)/.test(e.message) && !e.message.includes("topsecret"),
      );
      await assert.rejects(runNotifyCommand("test", { values: { bot: "lead" }, flags: { "dry-run": true } }), /unknown connector type/);
    });
  });
});

describe("watcher code stamp", () => {
  it("covers every folder of lib at any depth, so a connector- or command-only update replaces a running watcher", () => {
    const lib = path.resolve("lib");
    const dirs = codeDirs().map((d) => path.resolve(d));
    const walk = (dir) => {
      for (const d of readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory())) {
        assert.ok(dirs.includes(path.join(dir, d.name)), path.relative(lib, path.join(dir, d.name)));
        walk(path.join(dir, d.name));
      }
    };
    walk(lib);
    assert.ok(dirs.includes(path.join(lib, "notifiers")));
    assert.ok(dirs.includes(path.join(lib, "cli", "commands")));
    assert.ok(dirs.includes(lib));
    assert.ok(dirs.includes(path.resolve("bin")));
  });
});
