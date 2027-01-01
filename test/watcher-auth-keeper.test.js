import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { AUTH_CHECK_MS, createAuthKeeper, makeAuthAlert } from "../lib/watcher/auth-keeper.js";
import { AUTH_STATUS, wakeReason } from "../lib/wake/statuses.js";
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { cliEnv } from "./cli-env.js";
import { SESSION_TOKEN } from "./fixtures.js";
import { tempHome } from "./helpers/temp.js";

const T0 = Date.parse("2026-10-28T00:00:00.000Z");
const flush = () => new Promise((r) => setImmediate(r));

const DAY = 24 * 60 * 60_000;

/**
 * A keeper on an injected clock and timer; `renewWith` decides what each check gets, `reached` whether an alert
 * reaches a bot, and `told` is what a previous watcher kept (this one's is in `told()`).
 */
function setup({ renewWith, reached = () => true, told = null } = {}) {
  const logs = [];
  const alerts = [];
  const timers = [];
  let now = T0;
  let renews = 0;
  let kept = told;
  const keeper = createAuthKeeper({
    renew: async () => {
      renews++;
      return renewWith();
    },
    log: (event, fields = {}) => logs.push({ event, ...fields }),
    alert: async (auth) => {
      alerts.push(auth);
      return reached();
    },
    told,
    saveTold: (problem) => {
      kept = problem;
    },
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
    told: () => kept,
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

  it("a failing renewal is told once however often it is retried, and again when it fails anew after a fix", async () => {
    let fail = true;
    let n = 0;
    const t = setup({ renewWith: () => (fail ? Promise.reject(renewFailed(`Getting a new shared T3 API key failed: try ${++n}`)) : ok()) });
    await t.keeper.check();
    await flush();
    assert.deepEqual(t.alerts, [{ problem: "renew-failed", error: "Getting a new shared T3 API key failed: try 1", expiresAt: "2026-10-30T00:00:00.000Z" }]);
    assert.equal(t.keeper.status().problem, "renew-failed");

    for (let i = 0; i < 5; i++) {
      t.advance(DAY);
      await t.keeper.check();
      await flush();
    }
    assert.equal(t.alerts.length, 1, "no wake for a retry, whatever its error says");
    assert.match(t.keeper.status().lastError, /try 6$/, "watch --status has the latest error");

    fail = false;
    await t.keeper.check();
    assert.equal(t.keeper.status().problem, null);
    assert.ok(t.events().includes("auth-recovered"));
    assert.equal(t.told(), null);

    fail = true;
    t.advance(AUTH_CHECK_MS);
    await t.keeper.check();
    await flush();
    assert.equal(t.alerts.length, 2, "a new failure");
  });

  it("a restarted watcher doesn't tell it again, but tells a refusal", async () => {
    const first = setup({ renewWith: () => Promise.reject(renewFailed()) });
    await first.keeper.check();
    await flush();
    assert.equal(first.told(), "renew-failed");

    const next = setup({ renewWith: () => Promise.reject(renewFailed()), told: first.told() });
    await next.keeper.check();
    await flush();
    assert.deepEqual(next.alerts, []);
    assert.equal(next.keeper.status().problem, "renew-failed");
    next.keeper.noteRequestFailed(Object.assign(new Error("T3 refused the shared T3 API key (401)"), { code: "auth-required" }));
    await flush();
    assert.deepEqual(next.alerts.map((a) => a.problem), ["refused"]);
    assert.equal(next.told(), "refused");

    // A key T3 revoked isn't due for renewal: the check is fine, yet the refusal stands until a request works.
    const last = setup({ renewWith: () => ok(), told: next.told() });
    await last.keeper.check();
    assert.equal(last.keeper.status().problem, null, "what was told once is not the state now");
    last.keeper.noteRequestFailed(Object.assign(new Error("T3 refused the shared T3 API key (401)"), { code: "auth-required" }));
    await flush();
    assert.deepEqual(last.alerts, []);
    last.keeper.noteRequestOk();
    await flush();
    assert.equal(last.keeper.status().problem, null);
    assert.equal(last.told(), null);
  });

  it("a refusal is told again after requests worked in between, though the renewal never did; at most hourly", async () => {
    const t = setup({ renewWith: () => Promise.reject(renewFailed()) });
    const refuse = async () => {
      t.keeper.noteRequestFailed(Object.assign(new Error("T3 refused the shared T3 API key (401)"), { code: "auth-required" }));
      await flush();
    };
    const work = async () => {
      t.keeper.noteRequestOk();
      await flush();
    };
    await refuse();
    await work();
    assert.equal(t.keeper.status().problem, "renew-failed");
    await refuse();
    await work();
    assert.deepEqual(t.alerts.map((a) => a.problem), ["refused"], "a key that flaps is told once an hour at most");
    t.advance(5 * DAY);
    await refuse();
    await refuse();
    assert.deepEqual(t.alerts.map((a) => a.problem), ["refused", "refused"]);
  });

  it("a renewal failure behind a refusal wake still on its way sends no second one", async () => {
    let arrive;
    const delivery = new Promise((r) => {
      arrive = r;
    });
    const t = setup({ renewWith: () => Promise.reject(renewFailed()), reached: () => delivery });
    t.keeper.noteRequestFailed(Object.assign(new Error("T3 refused the shared T3 API key (401)"), { code: "auth-required" }));
    await flush();
    t.keeper.noteRequestOk();
    await flush();
    assert.equal(t.keeper.status().problem, "renew-failed");
    arrive(true);
    await flush();
    t.advance(AUTH_CHECK_MS);
    await t.keeper.check();
    await flush();
    assert.deepEqual(t.alerts.map((a) => a.problem), ["refused"]);
    assert.equal(t.told(), "renew-failed");
  });

  it("an alert that reached no bot is made again, an hour later", async () => {
    let up = false;
    const t = setup({ renewWith: () => Promise.reject(renewFailed()), reached: () => up });
    await t.keeper.check();
    await flush();
    await t.keeper.check();
    await flush();
    assert.equal(t.alerts.length, 1, "not on every failure");
    assert.equal(t.told(), null);
    up = true;
    for (let i = 0; i < 3; i++) {
      t.advance(AUTH_CHECK_MS);
      await t.keeper.check();
      await flush();
    }
    assert.equal(t.alerts.length, 2);
    assert.equal(t.told(), "renew-failed");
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
    assert.equal(t.alerts.length, 2, "the bot knows of worse already");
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

  it("goes to one bot, about no thread, with the problem, the redacted error and the fix", async () => {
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
    const reached = await alert({ problem: "refused", error: `T3 refused the shared T3 API key; Bearer ${SESSION_TOKEN}`, expiresAt: null });
    assert.equal(reached, true);
    assert.deepEqual(sent.map((s) => s.url), ["https://example.com/a"]);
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
    assert.deepEqual(logs.map((l) => [l.event, l.bot]), [["auth-wake-sent", "CoreBot"]]);
  });

  it("goes to the next bot when one can't be reached, and says when none can", async () => {
    const logs = [];
    const alertWith = (up) =>
      makeAuthAlert({
        readConfig: () => config,
        deliver: async (entry) => (up.includes(entry.url) ? { ok: true, status: 200, attempts: 1 } : { ok: false, attempts: 3, error: "HTTP 503" }),
        log: (event, fields) => logs.push([event, fields.bot]),
      });
    assert.equal(await alertWith(["https://example.com/b"])({ problem: "renew-failed", error: "x" }), true);
    assert.deepEqual(logs.splice(0), [["auth-wake-failed", "CoreBot"], ["auth-wake-sent", "GuideBot"]]);
    assert.equal(await alertWith([])({ problem: "renew-failed", error: "x" }), false);
    assert.deepEqual(logs, [["auth-wake-failed", "CoreBot"], ["auth-wake-failed", "GuideBot"]]);
  });

  it("a dry run only logs the payload; a watcher that lost the pid file sends nothing", async () => {
    const sent = [];
    const logs = [];
    const deliver = async () => {
      sent.push(1);
      return { ok: true, attempts: 1 };
    };
    await makeAuthAlert({ readConfig: () => config, deliver, log: (event) => logs.push(event), dryRun: true })({ problem: "refused", error: "x" });
    assert.deepEqual(logs, ["notify-dry-run"]);
    await makeAuthAlert({ readConfig: () => config, deliver, log: () => {}, canSend: () => false })({ problem: "refused", error: "x" });
    assert.equal(sent.length, 0);
  });
});

describe("auth-failing wake from a watcher lane", () => {
  const lib = (f) => JSON.stringify(pathToFileURL(path.resolve("lib", f)).href);
  /** One watcher run on a backend whose renewal fails: prints the bots it would wake (a dry run), then exits. */
  const script = `
    import { CAPABILITIES, openWorker } from ${lib("backend/index.js")};
    import { createLane } from ${lib("watcher/lane.js")};
    const group = (name, own) => ({ ...Object.fromEntries(CAPABILITIES[name].map((m) => [m, async () => null])), ...own });
    const fail = async () => { throw Object.assign(new Error("no new key"), { code: "auth-renew-failed" }); };
    const backend = {
      name: "alpha",
      connect: async () => ({}),
      auth: group("auth", { renew: fail }),
      events: group("events", { snapshot: async () => ({ threads: [] }), stream: () => ({ connected: true, start: () => {} }) }),
    };
    const woken = [];
    const status = {};
    const lane = createLane({
      worker: openWorker({ backend }), primary: false, status, report: () => {}, readTracked: () => [],
      startedAt: "2026-10-28T00:00:00.000Z", previousSeenAt: null,
      log: (event, f) => event === "notify-dry-run" && woken.push(f.payload.bot),
      canSend: () => true, ownsState: () => true, excludePids: () => [process.pid], dryRun: true,
    });
    await lane.start();
    while (!status.auth?.lastError) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 50));
    console.log(JSON.stringify({ woken, problem: status.auth.problem }));
    process.exit(0);
  `;

  it("wakes one of the bots, and none after the watcher restarts on the same failure", async () => {
    const home = tempHome("gd-auth-lane-");
    const entry = { url: "https://example.com/hook", key: "k" };
    writeFileSync(path.join(home, ".grokbot-dispatcher", "notify.json"), JSON.stringify({ bots: { CoreBot: entry, GuideBot: entry } }));
    const watch = async () => JSON.parse((await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], { env: cliEnv(home), timeout: 30_000 })).stdout);
    assert.deepEqual(await watch(), { woken: ["CoreBot"], problem: "renew-failed" });
    assert.deepEqual(await watch(), { woken: [], problem: "renew-failed" });
  });
});
