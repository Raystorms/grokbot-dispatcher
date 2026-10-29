import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sharedTokenPath, dataDir } from "../lib/paths.js";
import { cliEnv } from "./cli-env.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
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
  it("package.json: name, bin and Apache-2.0", () => {
    assert.equal(pkg.name, "grokbot-dispatcher");
    assert.deepEqual(pkg.bin, { "grokbot-dispatcher": "./bin/grokbot-dispatcher.mjs" });
    assert.equal(pkg.license, "Apache-2.0");
  });

  it("help names the CLI and its data dir", () => {
    const out = help(path.join(ROOT, "bin", "grokbot-dispatcher.mjs"));
    assert.match(out.help, /^grokbot-dispatcher — /);
    assert.ok(out.help.includes("threads.settled.json in the data folder,\n~/.grokbot-dispatcher by default"));
    assert.ok(!out.help.includes(".t3/bots"), "no old data folder in the help");
  });

  it("the PowerShell wrapper runs the CLI", { skip: process.platform !== "win32" }, () => {
    const out = JSON.parse(
      execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(ROOT, "grokbot-dispatcher.ps1"), "--help"], {
        encoding: "utf8",
        env: cliEnv(emptyHome()),
      }),
    );
    assert.match(out.help, /^grokbot-dispatcher — /);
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
    assert.equal(path.dirname(sharedTokenPath()), dataDir());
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
        const out = JSON.parse(r.stdout);
        assert.equal(out.ok, true, rel);
        assert.equal(out.running, false, rel);
        assert.deepEqual(out.stopped, { stopped: true, pid: oldWatcher.pid, wasRunning: true }, rel);
        await exited;
      } finally {
        oldWatcher.kill();
      }
    }
    assert.equal(existsSync(path.join(home, ".grokbot-dispatcher")), false);
  });
});
