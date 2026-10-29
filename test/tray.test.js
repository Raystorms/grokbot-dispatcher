import { describe, it } from "node:test";
import { guardChildProcesses } from "./helpers/child-guard.js";
guardChildProcesses();
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { helperSpec, openSetup, startTray, traySkipReason, TRAY_MAX_RETRIES } from "../lib/tray/index.js";
import { codeDirs, codeStamp, killTrayOf, readPidFile, spawnWatcherDetached, stopWatcher, trayStatus, watcherStatus } from "../lib/watcher/supervisor.js";
import { claudeRemoteControlEnabled, readSettings, setClaudeRemoteControl } from "../lib/state/settings.js";
import { cliEnv } from "./cli-env.js";
import { SESSION_TOKEN } from "./fixtures.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(HERE, "tray-fake-helper.mjs");
const BIN = path.join(HERE, "..", "bin", "grokbot-dispatcher.mjs");

const fake = (mode) => ({ command: process.execPath, args: [FAKE, mode] });

/** A supervisor on the fake helper. Timers run at once (no real delays); `waitFor` polls the logs. */
function run(mode, extra = {}) {
  const logs = [];
  const spawns = [];
  const changes = [];
  const exitHooks = [];
  const tray = startTray({
    platform: "win32",
    env: {},
    dataDir: "/Users/me/.grokbot-dispatcher",
    watcherPid: 4242,
    version: "9.9.9",
    helper: fake(mode),
    log: (event, fields = {}) => logs.push({ event, ...fields }),
    onChange: (s) => changes.push(s),
    spawnImpl: (cmd, args, opts) => {
      const child = spawn(cmd, args, opts);
      spawns.push(child);
      return child;
    },
    later: (ms, fn) => setImmediate(fn),
    cancel: (t) => clearImmediate(t),
    onProcessExit: (fn) => {
      exitHooks.push(fn);
      return () => exitHooks.splice(exitHooks.indexOf(fn), 1);
    },
    ...extra,
  });
  const waitFor = async (pred, what) => {
    const until = Date.now() + 15_000;
    while (!pred()) {
      if (Date.now() > until) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(logs)}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  return { tray, logs, spawns, changes, exitHooks, waitFor };
}

const exited = (child) =>
  child.exitCode != null || child.signalCode != null ? Promise.resolve() : new Promise((r) => child.once("exit", r));

describe("tray supervisor", () => {
  it("passes the data dir, watcher pid and version to the helper", async () => {
    const t = run("args");
    try {
      await t.waitFor(() => t.logs.some((l) => l.event === "tray-error"), "args line");
      const line = t.logs.find((l) => l.event === "tray-error").error;
      assert.deepEqual(JSON.parse(line.replace(/^args /, "")), ["/Users/me/.grokbot-dispatcher", "4242", "9.9.9"]);
      assert.ok(t.logs.some((l) => l.event === "tray-ready"));
      assert.deepEqual(t.tray.status(), { running: true, pid: t.spawns[0].pid, reason: null });
    } finally {
      t.tray.stop();
      await exited(t.spawns[0]);
    }
  });

  it("action:stop stops the watcher and kills the helper", async () => {
    let stops = 0;
    const t = run("stop", { stopWatcher: () => stops++ });
    try {
      await t.waitFor(() => stops > 0, "stopWatcher");
      await exited(t.spawns[0]);
      assert.equal(stops, 1);
      assert.equal(t.spawns.length, 1, "a stop is not a crash: no respawn");
      assert.ok(!t.logs.some((l) => l.event === "tray-exit"));
      assert.equal(t.tray.status().reason, "stopped");
      assert.equal(t.exitHooks.length, 0, "exit hook removed");
    } finally {
      t.tray.stop();
      for (const c of t.spawns) await exited(c);
    }
  });

  it("action:open-setup spawns `setup ui --open` detached", async () => {
    const calls = [];
    const t = run("open", {
      spawnSetup: () => openSetup({ spawnImpl: (cmd, args, opts) => (calls.push({ cmd, args, opts }), { unref() {} }) }),
    });
    try {
      await t.waitFor(() => calls.length > 0, "setup spawn");
      assert.equal(calls[0].cmd, process.execPath);
      assert.deepEqual(calls[0].args.slice(1), ["setup", "ui", "--open"]);
      assert.match(calls[0].args[0], /grokbot-dispatcher\.mjs$/);
      assert.equal(calls[0].opts.detached, true);
      assert.equal(calls[0].opts.stdio, "ignore");
    } finally {
      t.tray.stop();
      await exited(t.spawns[0]);
    }
  });

  it("action:update runs the watcher's update, and a failing one is logged, not thrown", async () => {
    let updates = 0;
    const t = run("update", {
      update: async () => {
        updates++;
        throw new Error("boom");
      },
    });
    try {
      await t.waitFor(() => t.logs.some((l) => l.event === "tray-update-failed"), "update");
      assert.equal(updates, 1);
      assert.ok(t.logs.some((l) => l.event === "tray-update"));
      assert.equal(t.tray.status().running, true, "the helper stays up");
    } finally {
      t.tray.stop();
      await exited(t.spawns[0]);
    }
  });

  it("logs error lines redacted", async () => {
    const t = run("error");
    try {
      await t.waitFor(() => t.logs.some((l) => l.event === "tray-error"), "error line");
      const { error } = t.logs.find((l) => l.event === "tray-error");
      assert.match(error, /could not load icon/);
      assert.ok(!error.includes(SESSION_TOKEN.slice(0, 20)), error);
    } finally {
      t.tray.stop();
      await exited(t.spawns[0]);
    }
  });

  it("retries a crashing helper 3 times, then logs tray-failed once", async () => {
    const t = run("crash");
    try {
      await t.waitFor(() => t.logs.some((l) => l.event === "tray-failed"), "tray-failed");
      await Promise.all(t.spawns.map(exited));
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(TRAY_MAX_RETRIES, 3);
      assert.equal(t.spawns.length, 1 + TRAY_MAX_RETRIES);
      assert.equal(t.logs.filter((l) => l.event === "tray-failed").length, 1);
      assert.equal(t.logs.filter((l) => l.event === "tray-exit").length, 1 + TRAY_MAX_RETRIES);
      assert.match(t.logs.find((l) => l.event === "tray-exit").error, /boom/);
      assert.deepEqual(t.tray.status(), { running: false, pid: null, reason: "failed" });
      assert.deepEqual(t.changes.at(-1), { running: false, pid: null, reason: "failed" });
    } finally {
      t.tray.stop();
      await Promise.all(t.spawns.map(exited));
    }
  });

  it("kills the helper on process exit", async () => {
    const t = run("args", { platform: "darwin" });
    try {
      await t.waitFor(() => t.logs.some((l) => l.event === "tray-ready"), "ready");
      assert.equal(t.exitHooks.length, 1);
      t.exitHooks[0]();
      await exited(t.spawns[0]);
      assert.equal(t.spawns.length, 1);
      assert.equal(t.tray.status().reason, "stopped");
    } finally {
      t.tray.stop();
      for (const c of t.spawns) await exited(c);
    }
  });

  it("on Windows leaves the helper to remove its icon and exit by itself on process exit", async () => {
    const t = run("args");
    await t.waitFor(() => t.logs.some((l) => l.event === "tray-ready"), "ready");
    try {
      t.exitHooks[0]();
      assert.equal(t.tray.status().reason, "stopped");
      assert.equal(t.exitHooks.length, 0, "exit hook removed");
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(t.spawns[0].exitCode, null, "not killed");
      assert.equal(t.spawns[0].signalCode, null, "not killed");
    } finally {
      // Stop the supervisor before killing, so any setImmediate-scheduled respawn is cancelled.
      t.tray.stop();
      for (const c of t.spawns) if (c.exitCode === null && c.signalCode === null) c.kill();
      await Promise.all(t.spawns.map(exited));
    }
  });

  it("killTrayOf on Windows waits for the helper to exit by itself, and kills it only if it stays", () => {
    const gone = (after) => {
      let probes = 0;
      const killed = [];
      const kill = (pid, sig) => {
        if (sig !== 0) return killed.push(pid);
        if (++probes > after) throw Object.assign(new Error("gone"), { code: "ESRCH" });
      };
      return { kill, killed };
    };
    const exits = gone(2);
    assert.equal(killTrayOf({ tray: { running: true, pid: 777 } }, { kill: exits.kill, platform: "win32" }), true);
    assert.deepEqual(exits.killed, [], "it exited by itself");
    const hangs = gone(Infinity);
    const start = Date.now();
    assert.equal(killTrayOf({ tray: { running: true, pid: 777 } }, { kill: hangs.kill, platform: "win32", trayExitMs: 300 }), true);
    assert.ok(Date.now() - start >= 300);
    assert.deepEqual(hangs.killed, [777], "killed once the wait ran out");
  });

  describe("no tray", () => {
    const cases = [
      ["dry-run", { dryRun: true }, "dry-run"],
      ["WATCH_DIR", { env: { GROKBOT_DISPATCHER_WATCH_DIR: "/tmp/w" } }, "watch-dir"],
      ['settings {"tray":false}', { settings: { tray: false } }, "opted-out"],
      ["GROKBOT_DISPATCHER_TRAY=0", { env: { GROKBOT_DISPATCHER_TRAY: "0" } }, "opted-out"],
      ["linux", { platform: "linux" }, "unsupported-platform"],
    ];
    for (const [name, opts, reason] of cases) {
      it(name, () => {
        let spawned = 0;
        const tray = startTray({ platform: "win32", env: {}, helper: fake("args"), spawnImpl: () => spawned++, ...opts });
        assert.equal(spawned, 0);
        assert.deepEqual(tray.status(), { running: false, pid: null, reason });
        assert.equal(traySkipReason({ platform: "win32", env: {}, ...opts }), reason);
      });
    }

    it("tray on by default, and with {\"tray\": true}", () => {
      assert.equal(traySkipReason({ platform: "darwin", env: {} }), null);
      assert.equal(traySkipReason({ platform: "win32", env: { GROKBOT_DISPATCHER_TRAY: "1" }, settings: { tray: true } }), null);
    });

    it("a missing helper file is skipped quietly", () => {
      const logs = [];
      const tray = startTray({ platform: "darwin", env: {}, exists: () => false, log: (e) => logs.push(e), spawnImpl: () => assert.fail("spawned") });
      assert.deepEqual(tray.status(), { running: false, pid: null, reason: "no-helper" });
      assert.deepEqual(logs, []);
    });
  });

  it("picks the helper by platform", () => {
    const yes = () => true;
    const win = helperSpec("win32", { dir: "/x", exists: yes });
    assert.equal(win.command, "powershell");
    assert.deepEqual(win.args, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", path.join("/x", "tray-win.ps1")]);
    const mac = helperSpec("darwin", { dir: "/x", exists: yes });
    assert.equal(mac.command, "osascript");
    assert.deepEqual(mac.args, ["-l", "JavaScript", path.join("/x", "tray-mac.jxa")]);
    assert.deepEqual(helperSpec("linux", { exists: yes }), { skip: "unsupported-platform" });
    assert.deepEqual(helperSpec("win32", { exists: () => false }), { skip: "no-helper" });
  });
});

describe("settings.json", () => {
  it("reads an object, else {}", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-settings-"));
    try {
      const file = path.join(dir, "settings.json");
      assert.deepEqual(readSettings(file), {});
      writeFileSync(file, '{"tray": false}');
      assert.deepEqual(readSettings(file), { tray: false });
      writeFileSync(file, "[1]");
      assert.deepEqual(readSettings(file), {});
      writeFileSync(file, "{nope");
      assert.deepEqual(readSettings(file), {});
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the claude backend's Remote Control opt-in", () => {
  it("off unless settings.json's claude.remoteControl is true", () => {
    assert.equal(claudeRemoteControlEnabled({}), false);
    assert.equal(claudeRemoteControlEnabled({ claude: {} }), false);
    assert.equal(claudeRemoteControlEnabled({ claude: { remoteControl: false } }), false);
    assert.equal(claudeRemoteControlEnabled({ claude: { remoteControl: true } }), true);
    assert.equal(claudeRemoteControlEnabled(undefined), false, "reads settings.json itself when none is given");
  });

  it("setClaudeRemoteControl turns it on and off, leaving the rest of settings.json alone", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-settings-rc-"));
    try {
      const file = path.join(dir, "settings.json");
      writeFileSync(file, '{"tray": false}');
      assert.equal(setClaudeRemoteControl(true, { settingsFile: file }), true);
      assert.deepEqual(readSettings(file), { tray: false, claude: { remoteControl: true } });
      assert.equal(claudeRemoteControlEnabled(readSettings(file)), true);

      assert.equal(setClaudeRemoteControl(false, { settingsFile: file }), false);
      assert.deepEqual(readSettings(file), { tray: false }, "turning it off removes the key instead of leaving remoteControl: false");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("turning it off on a file that never had it set is a no-op", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-settings-rc-"));
    try {
      const file = path.join(dir, "settings.json");
      assert.equal(setClaudeRemoteControl(false, { settingsFile: file }), false);
      assert.deepEqual(readSettings(file), {});
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("watch --status tray field", () => {
  const live = { running: true };
  it("reports what the running watcher recorded", () => {
    assert.deepEqual(trayStatus({ tray: { running: true, pid: process.pid, reason: null } }, live), { running: true, pid: process.pid, reason: null });
    assert.deepEqual(trayStatus({ tray: { running: false, pid: null, reason: "opted-out" } }, live), { running: false, pid: null, reason: "opted-out" });
    assert.deepEqual(trayStatus({}, live), { running: false, pid: null, reason: "unknown" });
    assert.deepEqual(trayStatus({ tray: { running: true, pid: 1 } }, live, { kill: () => { throw Object.assign(new Error(), { code: "ESRCH" }); } }), {
      running: false,
      pid: 1,
      reason: "process-gone",
    });
    assert.deepEqual(trayStatus(null, { running: false }), { running: false, pid: null, reason: "watcher-not-running" });
  });

  it("whoever kills the watcher kills its recorded helper too (Windows skips exit handlers)", () => {
    const killed = [];
    const kill = (pid) => killed.push(pid);
    assert.equal(killTrayOf({ tray: { running: true, pid: 777 } }, { kill, platform: "darwin" }), true);
    assert.equal(killTrayOf({ tray: { running: false, pid: null, reason: "failed" } }, { kill, platform: "darwin" }), false);
    assert.equal(killTrayOf({}, { kill, platform: "darwin" }), false);
    assert.equal(killTrayOf({ tray: { running: true, pid: process.pid } }, { kill, platform: "darwin" }), false, "never itself");
    assert.deepEqual(killed, [777]);
  });

  it("a tray's stop for a replaced watcher leaves the successor's pid file alone", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-only-"));
    try {
      const pidFile = path.join(dir, "watch.pid.json");
      const successor = { pid: 999_999_999, heartbeatAt: new Date().toISOString() };
      writeFileSync(pidFile, JSON.stringify(successor));
      const r = stopWatcher({ pidFile, lastFile: path.join(dir, "watch.last.json"), onlyPid: process.pid });
      assert.equal(r.notOwner, true);
      assert.equal(r.pid, successor.pid);
      assert.deepEqual(readPidFile({ pidFile }), successor);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("watcherStatus includes it, and the last Update", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-status-"));
    try {
      const pidFile = path.join(dir, "watch.pid.json");
      const tray = { running: true, pid: process.pid, reason: null };
      const update = { state: "up-to-date", message: "Up to date at abc1234", at: new Date().toISOString() };
      writeFileSync(pidFile, JSON.stringify({ pid: process.pid, heartbeatAt: new Date().toISOString(), tray, update }));
      assert.deepEqual(watcherStatus({ pidFile }).tray, tray);
      assert.deepEqual(watcherStatus({ pidFile }).update, update, "the tray's last Update");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the CLI prints it", () => {
    const home = mkdtempSync(path.join(tmpdir(), "gd-cli-"));
    try {
      const r = spawnSync(process.execPath, [BIN, "watch", "--status"], {
        env: cliEnv(home, { GROKBOT_DISPATCHER_WATCH_DIR: path.join(home, "w") }),
        encoding: "utf8",
      });
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(JSON.parse(r.stdout).tray, { running: false, pid: null, reason: "watcher-not-running" });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("codeDirs", () => {
  it("covers lib itself, the folders under it and bin", () => {
    const lib = path.join(HERE, "..", "lib");
    const dirs = codeDirs().map((d) => path.resolve(d));
    for (const d of [lib, path.join(lib, "watcher"), path.join(lib, "tray"), path.dirname(BIN)]) assert.ok(dirs.includes(path.resolve(d)), d);
  });

  it("a stamp over them moves when a file directly in lib changes", () => {
    assert.ok(codeStamp() >= Math.round(statSync(path.join(HERE, "..", "lib", "paths.js")).mtimeMs));
  });
});

describe("spawnWatcherDetached", () => {
  it("starts the CLI's bin with watch --run", () => {
    let call;
    spawnWatcherDetached({ dryRun: true, spawn: (cmd, args, opts) => ((call = { cmd, args, opts }), { pid: 4242, unref: () => {} }) });
    assert.equal(call.cmd, process.execPath);
    assert.deepEqual(call.args, [path.resolve(BIN), "watch", "--run", "--dry-run"]);
    assert.ok(existsSync(call.args[0]));
  });
});

describe("codeStamp", () => {
  for (const ext of ["ps1", "jxa"]) {
    it(`changes when a .${ext} changes`, () => {
      const dir = mkdtempSync(path.join(tmpdir(), "gd-stamp-"));
      try {
        const sub = path.join(dir, "tray");
        mkdirSync(sub);
        const js = path.join(dir, "a.js");
        const helper = path.join(sub, `tray.${ext}`);
        writeFileSync(js, "");
        writeFileSync(helper, "");
        const old = new Date("2026-01-01T00:00:00Z");
        utimesSync(js, old, old);
        utimesSync(helper, old, old);
        const before = codeStamp([dir, sub]);
        const newer = new Date("2026-02-01T00:00:00Z");
        utimesSync(helper, newer, newer);
        assert.notEqual(codeStamp([dir, sub]), before);
        assert.equal(codeStamp([dir, sub]), newer.getTime());
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});
