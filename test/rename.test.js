import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { envValue } from "../lib/env.js";
import { backendName } from "../lib/backends/index.js";
import { resolveStallMs } from "../lib/notify-state.js";
import { resolveJobHoldMs } from "../lib/worktree-jobs.js";
import { lazyStartDryRun } from "../lib/watcher.js";
import { botTokenPath, dataDir, watchDir } from "../lib/paths.js";
import { cliEnv } from "./cli-env.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const MIN = 60_000;
const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));

/** A home that has no state, so nothing real is read. */
const emptyHome = () => mkdtempSync(path.join(tmpdir(), "gd-rename-"));

/** Run an entry with --help in an empty home. */
function help(file, args = ["--help"], { shell = false } = {}) {
  const env = cliEnv(emptyHome());
  const r = shell
    ? spawnSync(`"${file}" ${args.join(" ")}`, { env, encoding: "utf8", shell: true })
    : spawnSync(process.execPath, [file, ...args], { env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

describe("the grokbot-dispatcher name", () => {
  it("package.json: name, bins (t3bot kept as a legacy alias) and Apache-2.0", () => {
    assert.equal(pkg.name, "grokbot-dispatcher");
    assert.deepEqual(pkg.bin, { "grokbot-dispatcher": "./bin/grokbot-dispatcher.mjs", t3bot: "./bin/t3bot.mjs" });
    assert.equal(pkg.license, "Apache-2.0");
  });

  it("help names the CLI and its data dir", () => {
    const out = help(path.join(ROOT, "bin", "grokbot-dispatcher.mjs"));
    assert.match(out.help, /^grokbot-dispatcher — /);
    assert.ok(out.help.includes("<bot>.threads.json in the data folder, ~/.grokbot-dispatcher by default"));
    assert.ok(!/t3bot|\.t3\/bots/.test(out.help), "no old name in the help");
  });

  it("the legacy t3bot entry script runs the same CLI", () => {
    assert.deepEqual(help(path.join(ROOT, "bin", "t3bot.mjs")), help(path.join(ROOT, "bin", "grokbot-dispatcher.mjs")));
    const unknown = (entry) => spawnSync(process.execPath, [path.join(ROOT, "bin", entry), "no-such-command"], { encoding: "utf8", env: cliEnv(emptyHome()) });
    const [a, b] = [unknown("t3bot.mjs"), unknown("grokbot-dispatcher.mjs")];
    assert.equal(a.status, 1);
    assert.equal(a.stdout, b.stdout);
  });

  it("the legacy t3bot.cmd shim runs the same CLI as grokbot-dispatcher.cmd", { skip: process.platform !== "win32" }, () => {
    assert.deepEqual(help(path.join(ROOT, "t3bot.cmd"), ["--help"], { shell: true }), help(path.join(ROOT, "grokbot-dispatcher.cmd"), ["--help"], { shell: true }));
  });

  it("the PowerShell wrappers run the same CLI", { skip: process.platform !== "win32" }, () => {
    const ps = (file) =>
      JSON.parse(
        execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(ROOT, file), "--help"], {
          encoding: "utf8",
          env: cliEnv(emptyHome()),
        }),
      );
    assert.deepEqual(ps("t3bot.ps1"), ps("grokbot-dispatcher.ps1"));
  });

  it("LICENSE is Apache 2.0 and NOTICE credits the author", () => {
    assert.match(readFileSync(path.join(ROOT, "LICENSE"), "utf8"), /Apache License\s+Version 2\.0, January 2004/);
    assert.ok(readFileSync(path.join(ROOT, "NOTICE"), "utf8").includes("Raystorms (https://github.com/Raystorms)"));
  });

  it("no tracked file names the old private repo or its paths", () => {
    const banned = [["t3", "GrokBot"], ["t3-grokb", "-bot"], ["Game", "-wt-"], ["Unity\\", "Game"]].map((p) => p.join(""));
    const files = execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" }).split("\n").filter(Boolean);
    for (const rel of files) {
      if (rel === "LICENSE") continue;
      const text = readFileSync(path.join(ROOT, rel), "utf8");
      for (const word of banned) assert.ok(!text.includes(word), `${rel} still contains ${word}`);
    }
  });
});

describe("data folder", () => {
  it("is ~/.grokbot-dispatcher; GROKBOT_DISPATCHER_HOME moves it (a relative one from the home folder)", () => {
    assert.equal(dataDir({}), path.join(homedir(), ".grokbot-dispatcher"));
    assert.equal(dataDir({ GROKBOT_DISPATCHER_HOME: path.resolve("C:/data/gd") }), path.resolve("C:/data/gd"));
    assert.equal(dataDir({ GROKBOT_DISPATCHER_HOME: "gd" }), path.join(homedir(), "gd"));
    assert.equal(path.dirname(botTokenPath("grok")), dataDir());
  });

  it("the old ~/.t3/bots is neither read nor changed: a new install starts empty", () => {
    const home = emptyHome();
    const old = path.join(home, ".t3", "bots");
    mkdirSync(old, { recursive: true });
    writeFileSync(path.join(old, "notify.json"), '{"bots":{"grok":{"url":"https://example.invalid/hook"}}}\n');
    const r = spawnSync(process.execPath, [path.join(ROOT, "bin", "grokbot-dispatcher.mjs"), "notify", "list"], { encoding: "utf8", env: cliEnv(home) });
    const out = JSON.parse(r.stdout);
    assert.equal(out.configPath, path.join(home, ".grokbot-dispatcher", "notify.json"));
    assert.deepEqual(out.bots ?? [], []);
    assert.deepEqual(readFileSync(path.join(old, "notify.json"), "utf8"), '{"bots":{"grok":{"url":"https://example.invalid/hook"}}}\n');
    assert.equal(existsSync(path.join(old, "MOVED-TO-GROKBOT-DISPATCHER.txt")), false);
  });

  it("old watchers in ~/.t3/bots (main and dry run) can be stopped after the update, as the README says", async () => {
    const home = emptyHome();
    for (const rel of ["~/.t3/bots", "~/.t3/bots/watch-dry-run"]) {
      const old = path.join(home, rel.slice(2));
      mkdirSync(old, { recursive: true });
      const oldWatcher = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
      try {
        const now = new Date().toISOString();
        writeFileSync(path.join(old, "watch.pid.json"), JSON.stringify({ pid: oldWatcher.pid, startedAt: now, heartbeatAt: now }));
        const exited = new Promise((resolve) => oldWatcher.once("exit", resolve));
        const env = cliEnv(home, { GROKBOT_DISPATCHER_WATCH_DIR: rel });
        const r = spawnSync(process.execPath, [path.join(ROOT, "bin", "grokbot-dispatcher.mjs"), "watch", "--stop"], { encoding: "utf8", env });
        assert.deepEqual(JSON.parse(r.stdout), { ok: true, stopped: true, pid: oldWatcher.pid, wasRunning: true }, rel);
        await exited;
      } finally {
        oldWatcher.kill();
      }
    }
    assert.equal(existsSync(path.join(home, ".grokbot-dispatcher")), false);
  });
});

describe("environment variables: GROKBOT_DISPATCHER_*, with the legacy T3BOT_* names", () => {
  it("the new name wins, the legacy one is read when the new one is unset", () => {
    assert.equal(envValue("X", { GROKBOT_DISPATCHER_X: "new", T3BOT_X: "old" }), "new");
    assert.equal(envValue("X", { T3BOT_X: "old" }), "old");
    assert.equal(envValue("X", {}), undefined);
    // An empty new one counts as unset (PowerShell can't even set one).
    assert.equal(envValue("X", { GROKBOT_DISPATCHER_X: "", T3BOT_X: "old" }), "old");
    assert.equal(envValue("X", { GROKBOT_DISPATCHER_X: "" }), "");
  });

  it("backend, stall window, job-hold cap and lazy dry run read both names", () => {
    assert.equal(backendName({ env: { GROKBOT_DISPATCHER_BACKEND: "T3" } }), "t3");
    assert.equal(backendName({ env: { T3BOT_BACKEND: "Other" } }), "other");
    assert.equal(backendName({ env: { GROKBOT_DISPATCHER_BACKEND: "t3", T3BOT_BACKEND: "other" } }), "t3");
    assert.equal(resolveStallMs({ env: { T3BOT_STALL_MINUTES: "7" } }), 7 * MIN);
    assert.equal(resolveStallMs({ env: { GROKBOT_DISPATCHER_STALL_MINUTES: "8", T3BOT_STALL_MINUTES: "7" } }), 8 * MIN);
    assert.equal(resolveJobHoldMs({ env: { T3BOT_JOB_HOLD_MINUTES: "50" } }), 50 * MIN);
    assert.equal(resolveJobHoldMs({ env: { GROKBOT_DISPATCHER_JOB_HOLD_MINUTES: "45", T3BOT_JOB_HOLD_MINUTES: "50" } }), 45 * MIN);
    assert.equal(lazyStartDryRun({ env: { T3BOT_WATCH_DIR: "C:/tmp/iso" } }), true);
    assert.equal(lazyStartDryRun({ env: { GROKBOT_DISPATCHER_WATCH_DIR: "C:/tmp/iso" } }), true);
  });

  it("the legacy T3BOT_WATCH_DIR still moves the watcher's files", () => {
    const prev = { n: process.env.GROKBOT_DISPATCHER_WATCH_DIR, o: process.env.T3BOT_WATCH_DIR };
    delete process.env.GROKBOT_DISPATCHER_WATCH_DIR;
    process.env.T3BOT_WATCH_DIR = path.resolve("C:/tmp/gd-legacy-watch");
    try {
      assert.equal(watchDir(), path.resolve("C:/tmp/gd-legacy-watch"));
    } finally {
      for (const [k, v] of [["GROKBOT_DISPATCHER_WATCH_DIR", prev.n], ["T3BOT_WATCH_DIR", prev.o]]) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
