// `watch --login on|off`: the watcher (and its tray) start when the user logs in. Windows: a value in the user's Run
// key; macOS: a LaunchAgent. Per user, removable, no admin rights.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cliEnv } from "./cli-env.js";
import { AGENT_LABEL, launchAgentPath, loginStartStatus, parseRegQuery, RUN_KEY, RUN_VALUE, RUN_VALUE_MAX, setLoginStart, windowsCommand, windowsScript, windowsScriptPath } from "../lib/watcher/login-start.js";
import { DATA_DIR_ENV } from "../lib/paths.js";

const BIN = fileURLToPath(new URL("../bin/grokbot-dispatcher.mjs", import.meta.url));
const tempHome = () => realpathSync(mkdtempSync(path.join(tmpdir(), "gd-login-")));

/** `reg.exe` as far as these commands go, over an in-memory Run key: what it prints and how it exits. */
function fakeReg() {
  const values = new Map();
  const calls = [];
  const run = async (file, args) => {
    calls.push([file, ...args]);
    assert.equal(file, "reg");
    const [op, key] = args;
    assert.equal(key, RUN_KEY);
    const name = args[args.indexOf("/v") + 1];
    if (op === "add") {
      values.set(name, args[args.indexOf("/d") + 1]);
      return { code: 0, stdout: "The operation completed successfully.\r\n", stderr: "" };
    }
    if (!values.has(name)) return { code: 1, stdout: "", stderr: "ERROR: The system was unable to find the specified registry key or value.\r\n" };
    if (op === "delete") {
      values.delete(name);
      return { code: 0, stdout: "The operation completed successfully.\r\n", stderr: "" };
    }
    return { code: 0, stdout: `\r\n${RUN_KEY.replace("HKCU", "HKEY_CURRENT_USER")}\r\n    ${name}    REG_SZ    ${values.get(name)}\r\n\r\n`, stderr: "" };
  };
  return { run, values, calls };
}

describe("login start: Windows (the user's Run key)", () => {
  const win = (dataDir) => ({ platform: "win32", execPath: "C:\\Program Files\\nodejs\\node.exe", binPath: "C:\\Users\\me\\grokbot-dispatcher\\bin\\grokbot-dispatcher.mjs", env: {}, dataDir });

  it("runs a script in the data folder, hidden, which runs `watch` with this install's node and bin; on, current and removable", async () => {
    const reg = fakeReg();
    const dir = tempHome();
    const deps = { ...win(dir), run: reg.run };
    assert.deepEqual(await loginStartStatus(deps), { on: false, where: `${RUN_KEY}\\${RUN_VALUE}`, platform: "win32" });
    const on = await setLoginStart(true, deps);
    assert.deepEqual([on.on, on.current], [true, true]);
    const value = reg.values.get(RUN_VALUE);
    assert.equal(value, `powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -Command & '${windowsScriptPath(dir)}'`);
    assert.ok(!value.includes('"'), "no double quotes: reg add takes it as it is");
    const script = readFileSync(windowsScriptPath(dir), "utf8");
    assert.ok(script.startsWith("\uFEFF"), "with a BOM: PowerShell 5.1 reads it as UTF-8");
    assert.match(script, /^& 'C:\\Program Files\\nodejs\\node\.exe' 'C:\\Users\\me\\grokbot-dispatcher\\bin\\grokbot-dispatcher\.mjs' watch\r$/m);
    // A moved install: still on, no longer current until it is turned on again.
    assert.equal((await loginStartStatus({ ...deps, binPath: "D:\\grokbot-dispatcher\\bin\\grokbot-dispatcher.mjs" })).current, false);
    const off = await setLoginStart(false, deps);
    assert.equal(off.on, false);
    assert.equal(reg.values.size, 0);
    assert.equal(existsSync(windowsScriptPath(dir)), false, "the script goes with it");
    assert.equal((await setLoginStart(false, deps)).on, false, "turning it off twice is fine");
    assert.ok(reg.calls.every(([, , key]) => key === RUN_KEY), "only the user's own Run key (HKCU): no admin rights");
  });

  it("keeps the Run value short whatever the paths, and refuses one Windows wouldn't run", async () => {
    const long = "C:\\Users\\me\\AppData\\Roaming\\nvm\\v22.11.0-with-a-very-long-folder-name-for-node-versions\\node.exe";
    const deep = `C:\\Users\\me\\${"projects\\".repeat(12)}grokbot-dispatcher\\bin\\grokbot-dispatcher.mjs`;
    const dir = tempHome();
    const cmd = windowsCommand({ ...win(dir), execPath: long, binPath: deep, env: { [DATA_DIR_ENV]: dir } });
    assert.ok(cmd.length <= RUN_VALUE_MAX, `${cmd.length} characters`);
    assert.match(windowsScript({ ...win(dir), execPath: "C:\\Users\\me\\it's\\node.exe", env: { [DATA_DIR_ENV]: "D:\\gd data" } }), new RegExp(`\\$env:${DATA_DIR_ENV} = 'D:\\\\gd data'\\r\\n& 'C:\\\\Users\\\\me\\\\it''s\\\\node\\.exe'`));
    const reg = fakeReg();
    await assert.rejects(setLoginStart(true, { ...win(`C:\\Users\\me\\${"x".repeat(200)}`), run: reg.run }), (e) => e.code === "login-start-failed" && /260/.test(e.message));
    assert.equal(reg.values.size, 0, "nothing written");
  });

  it("reads the value out of reg's own output, and reports a failed write", async () => {
    assert.equal(parseRegQuery("\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Run\r\n    OneDrive    REG_SZ    x.exe\r\n    grokbot-dispatcher    REG_SZ    powershell.exe -Command & 'a b' watch\r\n"), "powershell.exe -Command & 'a b' watch");
    assert.equal(parseRegQuery("    other    REG_SZ    x"), null);
    const denied = async () => ({ code: 1, stdout: "", stderr: "ERROR: Access is denied.\r\n" });
    await assert.rejects(setLoginStart(true, { ...win(tempHome()), run: denied }), (e) => e.code === "login-start-failed" && /Access is denied/.test(e.message));
  });

  it("on Windows: the real Run key takes the value and gives it back, then it is gone", { skip: process.platform !== "win32" && "Windows only" }, async () => {
    // A value and a data folder of the test's own, so a real login start is never touched.
    const deps = { valueName: `grokbot-dispatcher-test-${process.pid}`, dataDir: tempHome() };
    try {
      const on = await setLoginStart(true, deps);
      assert.deepEqual([on.on, on.current], [true, true]);
    } finally {
      await setLoginStart(false, deps);
    }
    assert.equal((await loginStartStatus(deps)).on, false);
  });
});

describe("login start: macOS (a LaunchAgent)", () => {
  it("writes a LaunchAgent that runs `watch` once at login, with the shell's PATH and the data folder, and removes it", async () => {
    const home = tempHome();
    const deps = { platform: "darwin", home, execPath: "/usr/local/bin/node", binPath: "/Users/me/grokbot-dispatcher/bin/grokbot-dispatcher.mjs", env: { PATH: "/opt/homebrew/bin:/usr/bin:/bin", [DATA_DIR_ENV]: "/Users/me/gd & co" } };
    const file = launchAgentPath(home);
    assert.equal(file, path.join(home, "Library", "LaunchAgents", `${AGENT_LABEL}.plist`));
    assert.equal((await loginStartStatus(deps)).on, false);
    const on = await setLoginStart(true, deps);
    assert.deepEqual([on.on, on.current, on.where], [true, true, file]);
    const text = readFileSync(file, "utf8");
    assert.match(text, /<string>\/Users\/me\/gd &amp; co<\/string>/, "escaped for XML");
    if (process.platform === "darwin") {
      // macOS's own reader: a valid plist with what launchd needs.
      execFileSync("plutil", ["-lint", file], { stdio: "pipe" });
      const json = JSON.parse(execFileSync("plutil", ["-convert", "json", "-o", "-", file], { encoding: "utf8" }));
      assert.deepEqual(json.ProgramArguments, [deps.execPath, deps.binPath, "watch"]);
      assert.deepEqual([json.Label, json.RunAtLoad, json.AbandonProcessGroup, json.WorkingDirectory], [AGENT_LABEL, true, true, home]);
      assert.deepEqual(json.EnvironmentVariables, { PATH: deps.env.PATH, [DATA_DIR_ENV]: "/Users/me/gd & co" });
      assert.equal(json.KeepAlive, undefined, "runs once: the watcher is its own process");
    }
    assert.equal((await loginStartStatus({ ...deps, execPath: "/opt/homebrew/bin/node" })).current, false, "another node: turn it on again");
    assert.equal((await setLoginStart(false, deps)).on, false);
    assert.equal(existsSync(file), false);
    assert.equal((await setLoginStart(false, deps)).on, false, "turning it off twice is fine");
  });

  it("the CLI: watch --login on and off, and watch --status shows it", { skip: process.platform !== "darwin" && "macOS only (elsewhere it would write the real login items)" }, () => {
    const home = tempHome();
    const env = cliEnv(home);
    const cli = (...args) => {
      const r = spawnSync(process.execPath, [BIN, ...args], { env, encoding: "utf8" });
      return { code: r.status, out: JSON.parse(r.stdout) };
    };
    const on = cli("watch", "--login", "on");
    assert.equal(on.code, 0);
    assert.deepEqual([on.out.loginStart.on, on.out.loginStart.current], [true, true]);
    const json = JSON.parse(execFileSync("plutil", ["-convert", "json", "-o", "-", launchAgentPath(home)], { encoding: "utf8" }));
    assert.deepEqual(json.ProgramArguments, [process.execPath, BIN, "watch"]);
    assert.equal(cli("watch", "--status").out.loginStart.on, true);
    assert.equal(cli("watch", "--login", "off").out.loginStart.on, false);
    assert.equal(existsSync(launchAgentPath(home)), false);
    const bad = cli("watch", "--login", "maybe");
    assert.equal(bad.code, 1);
    assert.equal(bad.out.ok, false);
  });
});

describe("login start: elsewhere", () => {
  it("says it isn't set up there", async () => {
    assert.deepEqual(await loginStartStatus({ platform: "linux" }), { on: false, supported: false, platform: "linux" });
    await assert.rejects(setLoginStart(true, { platform: "linux" }), (e) => e.code === "login-start-unsupported");
  });
});
