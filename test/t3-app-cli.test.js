import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { T3_CLI_ENV, runT3Cli, t3CliLaunch } from "../lib/backend/t3/cli-launch.js";

const ISSUE = ["auth", "session", "issue", "--base-dir", "/Users/me/.t3", "--json"];

/** The launcher T3 Code writes on macOS and Linux (v0.1.19-nightly), for the app at `app` (shell-quoted). */
const posixLauncher = (app, entry) => `#!/bin/sh
# Written by T3 Code: runs the desktop app's bundled t3 CLI.
export T3CODE_CLI_PATH='/Users/me/.t3/bin/t3'
home='/Users/me/.t3'
export T3CODE_HOME="\${T3CODE_HOME:-$home}"
export ELECTRON_RUN_AS_NODE=1
app=${app}
if [ ! -x "$app" ]; then
  echo "T3 Code has moved or been removed. Open the app once to update this command." >&2
  exit 127
fi
exec "$app" ${entry} "$@"
`;

/** The launcher T3 Code writes on Windows; `utf8`: with the code page lines it adds for a path that isn't ASCII. */
const windowsLauncher = (exe, entry, { utf8 = false } = {}) =>
  [
    "@echo off",
    "rem Written by T3 Code: runs the desktop app's bundled t3 CLI.",
    "setlocal EnableExtensions DisableDelayedExpansion",
    ...(utf8 ? [`for /f "tokens=2 delims=:." %%c in ('chcp') do set "t3_codepage=%%c"`, "chcp 65001 >nul"] : []),
    `set "T3CODE_CLI_PATH=C:\\Users\\me\\.t3\\bin\\t3.cmd"`,
    `if not defined T3CODE_HOME set "T3CODE_HOME=C:\\Users\\me\\.t3"`,
    `set "ELECTRON_RUN_AS_NODE=1"`,
    `set "T3CODE_DESKTOP_CLI_LAUNCHER=1"`,
    `if exist "${exe}" goto run`,
    ...(utf8 ? ["chcp %t3_codepage% >nul"] : []),
    "echo T3 Code has moved or been removed. Open the app once to update this command. 1>&2",
    "exit /b 127",
    ":run",
    `"${exe}" "${entry}" %*`,
    `set "t3_exit=%ERRORLEVEL%"`,
    ...(utf8 ? ["chcp %t3_codepage% >nul"] : []),
    "exit /b %t3_exit%",
    "",
  ].join("\r\n");

/** What a machine has: `files` (path -> text) can be read, those and `present` exist. */
function machine({ platform, files = {}, present = [], env = {} }) {
  const win = platform === "win32";
  return {
    platform,
    env,
    execPath: win ? "C:\\Program Files\\nodejs\\node.exe" : "/usr/local/bin/node",
    t3BaseDir: () => (win ? "C:\\Users\\me\\.t3" : "/Users/me/.t3"),
    existsSync: (p) => p in files || present.includes(p),
    readFileSync: (p) => {
      if (p in files) return files[p];
      throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
    },
  };
}

describe("t3CliLaunch with the T3 app's own CLI (macOS, Linux)", () => {
  const LAUNCHER = "/Users/me/.t3/bin/t3";
  const APP = "/Applications/T3 Code (Nightly).app/Contents/MacOS/T3 Code (Nightly)";
  const text = posixLauncher(`'${APP}'`, "'/Applications/T3 Code (Nightly).app/Contents/Resources/app.asar/apps/server/dist/bin.mjs'");

  it("runs the app's launcher, with T3's arguments only", () => {
    const launch = t3CliLaunch(ISSUE, machine({ platform: "darwin", files: { [LAUNCHER]: text }, present: [APP] }));
    assert.deepEqual(launch, { cmd: LAUNCHER, args: ISSUE });
  });

  it("finds an app whose path has a single quote in it", () => {
    const files = { [LAUNCHER]: posixLauncher(`'/Users/me/Alex'"'"'s Apps/T3 Code'`, "'/x/bin.mjs'") };
    assert.equal(t3CliLaunch(ISSUE, machine({ platform: "linux", files, present: ["/Users/me/Alex's Apps/T3 Code"] })).cmd, LAUNCHER);
  });

  it("falls back to npx when there is no launcher, or the app it runs is gone", () => {
    for (const files of [{}, { [LAUNCHER]: text }]) {
      const launch = t3CliLaunch(ISSUE, machine({ platform: "darwin", files }));
      assert.deepEqual(launch, { cmd: "npx", args: ["--yes", "t3@latest", ...ISSUE] });
    }
  });

  it("the override comes before the app's CLI", () => {
    const launch = t3CliLaunch(ISSUE, machine({ platform: "darwin", files: { [LAUNCHER]: text }, present: [APP], env: { [T3_CLI_ENV]: "/opt/t3-cli.js" } }));
    assert.deepEqual(launch, { cmd: "/usr/local/bin/node", args: ["/opt/t3-cli.js", "--yes", "t3@latest", ...ISSUE] });
  });
});

describe("t3CliLaunch with the T3 app's own CLI (Windows)", () => {
  const LAUNCHER = "C:\\Users\\me\\.t3\\bin\\t3.cmd";
  const EXE = "C:\\Users\\me\\AppData\\Local\\Programs\\t3code\\T3 Code (Nightly).exe";
  const ENTRY = "C:\\Users\\me\\AppData\\Local\\Programs\\t3code\\resources\\app.asar\\apps\\server\\dist\\bin.mjs";
  const args = ["auth", "session", "issue", "--base-dir", "C:\\Users\\me & co\\.t3", "--json"];

  it("starts the app's exe itself (no shell, no .cmd), as the launcher would", () => {
    const launch = t3CliLaunch(args, machine({ platform: "win32", files: { [LAUNCHER]: windowsLauncher(EXE, ENTRY) }, present: [EXE] }));
    assert.deepEqual(launch, { cmd: EXE, args: [ENTRY, ...args], env: { ELECTRON_RUN_AS_NODE: "1" } });
  });

  it("reads a path with a % or one that isn't ASCII as the launcher means it", () => {
    const exe = "C:\\Users\\me\\é 100% apps\\T3 Code.exe";
    const entry = "C:\\Users\\me\\é 100% apps\\resources\\app.asar\\apps\\server\\dist\\bin.mjs";
    const escaped = (p) => p.replaceAll("%", "%%");
    const files = { [LAUNCHER]: windowsLauncher(escaped(exe), escaped(entry), { utf8: true }) };
    const launch = t3CliLaunch(args, machine({ platform: "win32", files, present: [exe] }));
    assert.equal(launch.cmd, exe);
    assert.equal(launch.args[0], entry);
  });

  it("falls back to npx without a launcher, when the app is gone, or for a launcher it can't read", () => {
    for (const files of [{}, { [LAUNCHER]: windowsLauncher(EXE, ENTRY) }, { [LAUNCHER]: "@echo off\r\nnode C:\\t3\\cli.js %*\r\n" }]) {
      const has = machine({ platform: "win32", files });
      // npx-cli.js is looked for with the path rules of the machine the test runs on.
      const launch = t3CliLaunch(args, { ...has, existsSync: (p) => p.endsWith("npx-cli.js") || has.existsSync(p) });
      assert.equal(launch.cmd, has.execPath);
      assert.match(launch.args[0], /npx-cli\.js$/);
      assert.deepEqual(launch.args.slice(1), ["--yes", "t3@latest", ...args]);
    }
  });

  it("is spawned without a shell, with ELECTRON_RUN_AS_NODE added to the environment", async () => {
    const spawned = [];
    const spawn = (cmd, argv, opts) => {
      spawned.push({ cmd, argv, opts });
      const proc = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
      setImmediate(() => proc.emit("close", 0));
      return proc;
    };
    const deps = machine({ platform: "win32", files: { [LAUNCHER]: windowsLauncher(EXE, ENTRY) }, present: [EXE], env: { Path: "C:\\Windows" } });
    const r = await runT3Cli(args, { ...deps, spawn });
    assert.equal(r.status, 0);
    assert.equal(spawned[0].cmd, EXE);
    assert.ok(!spawned[0].opts.shell);
    assert.deepEqual(spawned[0].opts.env, { Path: "C:\\Windows", ELECTRON_RUN_AS_NODE: "1" });
  });
});

describe("runT3Cli through a real launcher", { skip: process.platform === "win32" }, () => {
  let home;
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "gd app cli-"));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it("passes T3's arguments on as they are and gives back what it prints", async () => {
    const entry = path.join(home, "bin.mjs");
    writeFileSync(entry, "process.stdout.write(JSON.stringify(process.argv.slice(2)));");
    const launcher = path.join(home, "bin", "t3");
    mkdirSync(path.dirname(launcher));
    writeFileSync(launcher, posixLauncher(`'${process.execPath}'`, `'${entry}'`));
    chmodSync(launcher, 0o755);
    const args = ["auth", "session", "issue", "--base-dir", path.join(home, "it's $HOME")];
    const r = await runT3Cli(args, { env: {}, t3BaseDir: () => home });
    assert.equal(r.error, null);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), args);
  });
});
