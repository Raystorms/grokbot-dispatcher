// The Windows tray helper (lib/tray/tray-win.ps1) against real processes. The menu can't be clicked
// on a CI runner, so these stay to the self-test and the exits once the watcher is gone; the icon
// and menu are checked by hand (see the PR).
import { describe, it } from "node:test";
import { guardChildProcesses } from "./helpers/child-guard.js";
import { alive, exited, goneWithin, killQuietly, lineFrom, writePidFile } from "./helpers/process.js";
guardChildProcesses();
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { helperSpec } from "../lib/tray/index.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HELPER = path.join(HERE, "..", "lib", "tray", "tray-win.ps1");
const TRAY_INDEX = path.join(HERE, "..", "lib", "tray", "index.js");
const EXIT_WITHIN_MS = 3000;
const spec = helperSpec("win32");

/** Its startup is slower: a PowerShell start, its stderr kept for the failure message, CRLF lines. */
const LINE = { timeoutMs: 30_000, stderr: true, eol: /\r?\n/ };
const startHelper = (dir, pid) => spawn(spec.command, [...spec.args, dir, String(pid), "0.0.0"], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });

it("tray-win.ps1 is ASCII only (Windows PowerShell 5.1 reads a script without a BOM as ANSI)", () => {
  const bytes = readFileSync(HELPER);
  const bad = bytes.findIndex((b) => b > 0x7e || (b < 0x20 && b !== 0x0a && b !== 0x0d && b !== 0x09));
  assert.equal(bad, -1, `non-ASCII byte at offset ${bad}`);
});

// Opening the menu can't be scripted on a runner, so this guards the design by source: the checks run
// on a WinForms timer in the message loop the ContextMenuStrip shares, against a held process handle.
it("checks the watcher on a WinForms timer against a held process handle", () => {
  const src = readFileSync(HELPER, "utf8");
  assert.match(src, /New-Object System\.Windows\.Forms\.Timer/);
  assert.match(src, /System\.Windows\.Forms\.ContextMenuStrip/);
  assert.match(src, /\$null = \$watcher\.Handle/);
  assert.match(src, /\$watcher\.HasExited/);
});

// The supervisor kills the helper as soon as it reads `action:stop` (TerminateProcess on Windows runs
// no cleanup), so Stop watcher must remove the icon before it prints the line.
it("removes the icon before it prints action:stop", () => {
  const src = readFileSync(HELPER, "utf8");
  const handler = src.slice(src.indexOf("$stop.add_Click"));
  assert.ok(handler.indexOf("Remove-Icon") > 0 && handler.indexOf("Remove-Icon") < handler.indexOf("Out-Line 'action:stop'"));
});

it("reads no file but watch.pid.json", () => {
  const src = readFileSync(HELPER, "utf8").replace(/^\s*#.*$/gm, "");
  assert.deepEqual([...new Set(src.match(/[\w.-]+\.(json|token|key)\b/g))], ["watch.pid.json"]);
});

describe("Windows tray helper", { skip: process.platform !== "win32" && "Windows only" }, () => {
  it("-SelfTest prints ready and exits 0", () => {
    const r = spawnSync(spec.command, [...spec.args, "-SelfTest"], { encoding: "utf8", timeout: 60_000, windowsHide: true });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, "ready\n");
  });

  it("exits by itself within 3 s once the watcher pid it was given is killed", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "tray-win-"));
    const watcher = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    let helper;
    try {
      writePidFile(dir, watcher.pid);
      helper = startHelper(dir, watcher.pid);
      assert.equal(await lineFrom(helper, /\S/, LINE), "ready");
      assert.ok(alive(helper.pid));
      watcher.kill("SIGKILL");
      await exited(watcher);
      await goneWithin(helper.pid, EXIT_WITHIN_MS);
      await exited(helper);
      assert.equal(helper.exitCode, 0);
    } finally {
      killQuietly(helper);
      killQuietly(watcher);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exits once the pid file is removed or names another watcher", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "tray-win-"));
    const watcher = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const helpers = [];
    try {
      for (const change of [() => unlinkSync(path.join(dir, "watch.pid.json")), () => writePidFile(dir, watcher.pid + 1)]) {
        writePidFile(dir, watcher.pid);
        const helper = startHelper(dir, watcher.pid);
        helpers.push(helper);
        assert.equal(await lineFrom(helper, /\S/, LINE), "ready");
        change();
        await goneWithin(helper.pid, EXIT_WITHIN_MS);
        await exited(helper);
        assert.equal(helper.exitCode, 0);
        assert.ok(alive(watcher.pid));
      }
    } finally {
      for (const h of helpers) killQuietly(h);
      killQuietly(watcher);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("starts through the supervisor and exits within 3 s once that watcher is killed", async () => {
    // A stand-in watcher: the real supervisor starts the real helper as its child, and nothing
    // kills the helper when this process dies (a killed watcher runs no exit handler on Windows).
    const dir = mkdtempSync(path.join(tmpdir(), "tray-win-"));
    const script = `
      import { startTray } from ${JSON.stringify(pathToFileURL(TRAY_INDEX).href)};
      import { writeFileSync } from "node:fs";
      import path from "node:path";
      const dir = ${JSON.stringify(dir)};
      writeFileSync(path.join(dir, "watch.pid.json"), JSON.stringify({ pid: process.pid, trackedThreads: 0 }));
      startTray({
        platform: "win32",
        env: {},
        dataDir: dir,
        version: "0.0.0",
        log: (event, fields = {}) => process.stdout.write(JSON.stringify({ event, ...fields }) + "\\n"),
        onProcessExit: () => () => {},
      });
    `;
    const watcher = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "pipe"] });
    let trayPid;
    try {
      const ready = JSON.parse(await lineFrom(watcher, /"tray-ready"|"tray-exit"/, LINE));
      assert.equal(ready.event, "tray-ready", JSON.stringify(ready));
      trayPid = ready.trayPid;
      assert.ok(Number.isInteger(trayPid) && alive(trayPid));
      watcher.kill("SIGKILL");
      await exited(watcher);
      await goneWithin(trayPid, EXIT_WITHIN_MS);
      trayPid = null;
    } finally {
      killQuietly(trayPid);
      killQuietly(watcher);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
