import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { launchSetupUi, pingSetupUi, runSetupUiServer, stopSetupUi, withLaunchLock } from "../lib/setup-ui/launch.js";
import { readSetupUiRecord } from "../lib/state/setup-ui-store.js";
import { readNotifyConfig } from "../lib/state/notify-config.js";
import { isPidAlive } from "../lib/process-util.js";
import { BOT_ID } from "./fixtures.js";
import { cliEnv } from "./cli-env.js";
import { BIN, WEBHOOK_URL, makeKey, fakeClock, cookiesFrom, firstLine, waitFor, runCli } from "./setup-ui-helpers.js";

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
    const child = spawn(process.execPath, [BIN, "setup", "ui", "--run", "--bot", BOT_ID], { env, stdio: ["ignore", "pipe", "pipe"] });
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

    // Raw read on purpose: the record is the contract with `status`/`stop`, and only the file shows it never holds the token.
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
    assert.equal((await record(await post("/api/save", { name: "TestBot", url: "ftp://hooks.example.com", key }))).status, 400);
    assert.equal((await record(await post("/api/save", { name: "TestBot", url: WEBHOOK_URL, key: `${key}\nmore` }))).status, 400);
    assert.equal((await record(await post("/api/save", { name: "TestBot", url: key, key }))).status, 400);
    assert.equal((await record(await post("/api/save", { name: "TestBot", url: WEBHOOK_URL, key }, { Origin: "http://evil.example.com" }))).status, 403);
    // Failed send-test that carries the key: a URL that can't be reached (bad scheme).
    assert.equal((await record(await post("/api/send-test", { url: "ftp://hooks.example.com", key }))).status, 200);
    const ok = await record(await post("/api/save", { name: "TestBot", url: WEBHOOK_URL, key }));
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
    assert.equal(readNotifyConfig({ configFile: path.join(dataDir, "notify.json") }).bots[BOT_ID].key, key);
  });

  it("the launcher never puts the token in the child's argv or env", async () => {
    const recordFile = path.join(home, ".grokbot-dispatcher", "setup-ui.json");
    const env = cliEnv(home);
    let seen = null;
    const spySpawn = (cmd, args, opts) => {
      seen = { cmd, args: [...args], env: { ...opts.env } };
      return spawn(cmd, args, opts);
    };
    const out = await launchSetupUi({ bot: BOT_ID, timeoutMin: "5" }, { spawn: spySpawn, env, recordFile });
    pids.push(out.pid);
    const token = out.url.split("/s/")[1];
    assert.match(token, /^[0-9a-f]{64}$/);
    assert.deepEqual(seen.args.slice(1), ["setup", "ui", "--run", "--bot", BOT_ID, "--timeout", "5"]);
    assert.ok(!seen.args.join(" ").includes(token), "token in argv");
    for (const [k, v] of Object.entries(seen.env)) assert.ok(!String(v).includes(token), `token in env ${k}`);
    assert.equal(out.fallback, `grokbot-dispatcher notify set --bot ${BOT_ID}`);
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
    const first = await runCli(["setup", "ui", "--bot", BOT_ID], env);
    assert.equal(first.code, 0, first.stdout + first.stderr);
    const a = JSON.parse(first.stdout);
    pids.push(a.pid);
    assert.equal(a.ok, true);
    assert.match(a.url, /^http:\/\/127\.0\.0\.1:\d+\/s\/[0-9a-f]{64}$/);
    assert.ok(Date.parse(a.expiresAt) > Date.now());
    assert.equal(a.fallback, `grokbot-dispatcher notify set --bot ${BOT_ID}`);
    assert.equal((await fetch(a.url, { redirect: "manual" })).status, 200);

    const second = await runCli(["notify", "set", "--gui", "--bot", BOT_ID], env);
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
    const outs = await Promise.all([1, 2].map(() => launchSetupUi({ bot: BOT_ID }, { env, recordFile })));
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
    for (const args of [["setup", "ui", "--bot", BOT_ID, "--key", "x"], ["setup", "ui", "--timeout", "0"], ["setup", "ui", "--header", "bad header"]]) {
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
        { bot: BOT_ID },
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
