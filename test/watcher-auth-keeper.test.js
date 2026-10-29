import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { AUTH_ALERT_REPEAT_MS, AUTH_CHECK_MS, createAuthKeeper, makeAuthAlert } from "../lib/watcher/auth-keeper.js";
import { AUTH_STATUS, wakeReason } from "../lib/wake/statuses.js";
import { SESSION_TOKEN } from "./fixtures.js";

const T0 = Date.parse("2026-10-28T00:00:00.000Z");
const flush = () => new Promise((r) => setImmediate(r));

/** A keeper on an injected clock and timer; `renewWith` decides what each check gets. */
function setup({ renewWith } = {}) {
  const logs = [];
  const alerts = [];
  const timers = [];
  let now = T0;
  let renews = 0;
  const keeper = createAuthKeeper({
    renew: async () => {
      renews++;
      return renewWith();
    },
    log: (event, fields = {}) => logs.push({ event, ...fields }),
    alert: async (auth) => alerts.push(auth),
    now: () => now,
    later: (ms, fn) => timers.push({ ms, fn }),
    cancel: () => {},
  });
  return {
    keeper,
    logs,
    alerts,
    timers,
    events: () => logs.map((l) => l.event),
    renews: () => renews,
    advance: (ms) => {
      now += ms;
    },
  };
}

const ok = (extra = {}) => ({ renewed: false, expiresAt: "2026-11-20T00:00:00.000Z", renewAt: "2026-11-15T00:00:00.000Z", lastRenewAt: null, ...extra });
const renewFailed = (msg = "Getting a new shared T3 API key failed: npx not found") =>
  Object.assign(new Error(msg), { code: "auth-renew-failed", expiresAt: "2026-10-30T00:00:00.000Z" });

describe("auth keeper (watcher)", () => {
  it("checks at start and then every hour, keeping the expiry for watch --status", async () => {
    const t = setup({ renewWith: () => ok() });
    t.keeper.start();
    await flush();
    assert.equal(t.renews(), 1);
    assert.deepEqual(t.keeper.status(), {
      expiresAt: "2026-11-20T00:00:00.000Z",
      renewAt: "2026-11-15T00:00:00.000Z",
      lastRenewAt: null,
      lastCheckAt: new Date(T0).toISOString(),
      problem: null,
      lastError: null,
    });
    assert.equal(t.timers.length, 1);
    assert.equal(t.timers[0].ms, AUTH_CHECK_MS);
    t.timers[0].fn();
    await flush();
    assert.equal(t.renews(), 2);
    assert.deepEqual(t.alerts, []);
  });

  it("logs a renewal and each of its warnings (a revoke that failed, a renewal cut short and finished)", async () => {
    const warnings = ["revoking T3 session x failed", "A key renewal was cut short before the new key was stored"];
    const t = setup({ renewWith: () => ok({ renewed: true, lastRenewAt: "2026-10-28T00:00:00.000Z", warnings }) });
    await t.keeper.check();
    assert.deepEqual(t.events(), ["auth-renewed", "auth-renew-warning", "auth-renew-warning"]);
    assert.deepEqual(t.logs.filter((l) => l.event === "auth-renew-warning").map((l) => l.warning), warnings);
  });

  it("a failed renewal is told to every bot once, again only after the repeat interval, and cleared by a good check", async () => {
    let fail = true;
    const t = setup({ renewWith: () => (fail ? Promise.reject(renewFailed()) : ok()) });
    await t.keeper.check();
    await flush();
    assert.equal(t.alerts.length, 1);
    assert.deepEqual(t.alerts[0], { problem: "renew-failed", error: "Getting a new shared T3 API key failed: npx not found", expiresAt: "2026-10-30T00:00:00.000Z" });
    assert.equal(t.keeper.status().problem, "renew-failed");

    t.advance(AUTH_CHECK_MS);
    await t.keeper.check();
    await flush();
    assert.equal(t.alerts.length, 1, "not every hour");

    t.advance(AUTH_ALERT_REPEAT_MS);
    await t.keeper.check();
    await flush();
    assert.equal(t.alerts.length, 2);

    fail = false;
    await t.keeper.check();
    assert.equal(t.keeper.status().problem, null);
    assert.ok(t.events().includes("auth-recovered"));
  });

  it("a refused key is told at once (also after a renewal failure), survives a good check, and ends with a request that works", async () => {
    const t = setup({ renewWith: () => Promise.reject(renewFailed()) });
    await t.keeper.check();
    await flush();
    const refused = Object.assign(new Error("T3 refused the shared T3 API key (401)"), { code: "auth-required" });
    assert.equal(t.keeper.noteRequestFailed(refused), true);
    await flush();
    assert.deepEqual(t.alerts.map((a) => a.problem), ["renew-failed", "refused"]);
    // Refused again on the next poll: no new wake.
    t.keeper.noteRequestFailed(refused);
    await flush();
    assert.equal(t.alerts.length, 2);

    t.keeper.noteRequestOk();
    await flush();
    assert.equal(t.keeper.status().problem, "renew-failed", "the renewal still fails");
  });

  it("other request failures are not about the key", async () => {
    const t = setup({ renewWith: () => ok() });
    assert.equal(t.keeper.noteRequestFailed(Object.assign(new Error("fetch failed"), { code: "ECONNREFUSED" })), false);
    await flush();
    assert.deepEqual(t.alerts, []);
    assert.equal(t.keeper.status().problem, null);
  });
});

describe("auth-failing wake", () => {
  const config = { bots: { CoreBot: { type: "grokbot", url: "https://example.com/a" }, GuideBot: { type: "grokbot", url: "https://example.com/b" } } };

  it("goes to every configured bot, about no thread, with the problem, the redacted error and the fix", async () => {
    const sent = [];
    const logs = [];
    const alert = makeAuthAlert({
      readConfig: () => config,
      deliver: async (entry, wake) => {
        sent.push({ url: entry.url, wake });
        return { ok: true, status: 200, attempts: 1 };
      },
      log: (event, fields) => logs.push({ event, ...fields }),
      isoNow: () => "2026-10-28T00:00:00.000Z",
    });
    await alert({ problem: "refused", error: `T3 refused the shared T3 API key; Bearer ${SESSION_TOKEN}`, expiresAt: null });
    assert.deepEqual(sent.map((s) => s.url), ["https://example.com/a", "https://example.com/b"]);
    const { version, payload } = sent[0].wake;
    assert.equal(version, 1);
    assert.equal(payload.bot, "CoreBot");
    assert.equal(payload.threadId, null);
    assert.equal(payload.status, AUTH_STATUS);
    assert.equal(payload.reason, wakeReason(AUTH_STATUS));
    assert.equal(payload.reason, "auth");
    assert.equal(payload.auth.problem, "refused");
    assert.equal(payload.auth.fix, "grokbot-dispatcher auth --renew");
    assert.match(payload.auth.error, /^T3 refused the shared T3 API key/);
    assert.ok(!JSON.stringify(sent).includes(SESSION_TOKEN.slice(0, 20)), "no key in the wake");
    assert.deepEqual(logs.map((l) => [l.event, l.bot]), [["auth-wake-sent", "CoreBot"], ["auth-wake-sent", "GuideBot"]]);
  });

  it("a dry run only logs the payloads; a watcher that lost the pid file sends nothing", async () => {
    const sent = [];
    const logs = [];
    const deliver = async () => {
      sent.push(1);
      return { ok: true, attempts: 1 };
    };
    await makeAuthAlert({ readConfig: () => config, deliver, log: (event) => logs.push(event), dryRun: true })({ problem: "refused", error: "x" });
    assert.deepEqual(logs, ["notify-dry-run", "notify-dry-run"]);
    await makeAuthAlert({ readConfig: () => config, deliver, log: () => {}, canSend: () => false })({ problem: "refused", error: "x" });
    assert.equal(sent.length, 0);
  });
});
