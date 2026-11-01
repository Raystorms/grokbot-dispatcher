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
import { AGENT_LABEL, launchAgentPath, loginStartStatus, parseRegQuery, RUN_KEY, RUN_VALUE, setLoginStart, windowsCommand } from "../lib/watcher/login-start.js";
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
  const win = { platform: "win32", execPath: "C:\\Program Files\\nodejs\\node.exe", binPath: "C:\\Users\\me\\grokbot-dispatcher\\bin\\grokbot-dispatcher.mjs", env: {} };

  it("runs `watch` with this install's node and bin, hidden, and is on, current and removable", async () => {
    const reg = fakeReg();
    const deps = { ...win, run: reg.run };
    assert.deepEqual(await loginStartStatus(deps), { on: false, where: `${RUN_KEY}\\${RUN_VALUE}`, platform: "win32" });
    const on = await setLoginStart(true, deps);
    assert.deepEqual([on.on, on.current], [true, true]);
    const value = reg.values.get(RUN_VALUE);
    assert.equal(value, "powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -Command & 'C:\\Program Files\\nodejs\\node.exe' 'C:\\Users\\me\\grokbot-dispatcher\\bin\\grokbot-dispatcher.mjs' watch");
    assert.ok(!value.includes('"'), "no double quotes: reg add takes it as it is");
    // A moved install: still on, no longer current until it is turned on again.
    assert.equal((await loginStartStatus({ ...deps, binPath: "D:\\grokbot-dispatcher\\bin\\grokbot-dispatcher.mjs" })).current, false);
    const off = await setLoginStart(false, deps);
    assert.equal(off.on, false);
    assert.equal(reg.values.size, 0);
    assert.equal((await setLoginStart(false, deps)).on, false, "turning it off twice is fine");
    assert.ok(reg.calls.every(([, , key]) => key === RUN_KEY), "only the user's own Run key (HKCU): no admin rights");
  });

  it("carries the data folder, and quotes what PowerShell would read otherwise", () => {
    const cmd = windowsCommand({ ...win, execPath: "C:\\Users\\me\\it's\\node.exe", env: { [DATA_DIR_ENV]: "D:\\gd data" } });
    assert.equal(cmd, `powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -Command $env:${DATA_DIR_ENV}='D:\\gd data'; & 'C:\\Users\\me\\it''s\\node.exe' 'C:\\Users\\me\\grokbot-dispatcher\\bin\\grokbot-dispatcher.mjs' watch`);
  });

  it("reads the value out of reg's own output, and reports a failed write", async () => {
    assert.equal(parseRegQuery("\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Run\r\n    OneDrive    REG_SZ    x.exe\r\n    grokbot-dispatcher    REG_SZ    powershell.exe -Command & 'a b' watch\r\n"), "powershell.exe -Command & 'a b' watch");
    assert.equal(parseRegQuery("    other    REG_SZ    x"), null);
    const denied = async () => ({ code: 1, stdout: "", stderr: "ERROR: Access is denied.\r\n" });
    await assert.rejects(setLoginStart(true, { ...win, run: denied }), (e) => e.code === "login-start-failed" && /Access is denied/.test(e.message));
  });

  it("on Windows: the real Run key takes the value and gives it back, then it is gone", { skip: process.platform !== "win32" && "Windows only" }, async () => {
    // A value of the test's own, so a real login start is never touched.
    const deps = { valueName: `grokbot-dispatcher-test-${process.pid}` };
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
