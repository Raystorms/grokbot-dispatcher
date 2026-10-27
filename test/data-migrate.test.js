import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MOVED_NOTE, legacyStateFiles, migrateLegacyData } from "../lib/data-migrate.js";
import { dataDir } from "../lib/paths.js";
import { retireLegacyWatcher } from "../lib/watcher.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const NOW = new Date("2026-10-27T10:00:00.000Z");
const OLD_MTIME = new Date("2026-10-01T08:00:00.000Z");

/** A home with the old ~/.t3/bots layout: state files, transient files, the dry-run folder and a checkout. */
function legacyHome(files = null) {
  const home = mkdtempSync(path.join(tmpdir(), "gd-migrate-"));
  const from = path.join(home, ".t3", "bots");
  const to = path.join(home, ".grokbot-dispatcher");
  mkdirSync(from, { recursive: true });
  const all = files ?? {
    "grok.token": "aaaaaaaaaaaaaaaaaaaa.bbbbbbbbbbbbbbbbbbbb\n",
    "grok.threads.json": '{"threads":[{"threadId":"t1"}]}\n',
    "grok.sent.json": '{"threads":{}}\n',
    "grok.read.json": "{}\n",
    "grok.worktree-claims.json": "{}\n",
    "grok.worktrees.json": "{}\n",
    "notify.json": '{"bots":{"grok":{"url":"https://example.invalid/hook","key":"Bearer k"}}}\n',
    "notify-state.json": '{"createdAt":"2026-10-01T00:00:00.000Z","threads":{}}\n',
    "takeover.json": '{"threads":{}}\n',
    "auto-resume.json": '{"threads":{}}\n',
    "watch.pid.json": '{"pid":4242}\n',
    "watch.log": '{"event":"start"}\n',
    "watch.log.1": '{"event":"older"}\n',
    [path.join("watch-dry-run", "notify-state.json")]: "{}\n",
    [path.join("watch-dry-run", "watch.log")]: "{}\n",
  };
  for (const [rel, text] of Object.entries(all)) {
    mkdirSync(path.dirname(path.join(from, rel)), { recursive: true });
    writeFileSync(path.join(from, rel), text);
    utimesSync(path.join(from, rel), OLD_MTIME, OLD_MTIME);
  }
  return { home, from, to, files: all };
}

/** Lock and temp files, and a checkout of the tool kept in the old folder (as the old install docs did). */
function addNoise(from) {
  writeFileSync(path.join(from, "grok.threads.json.lock"), "123:abc");
  writeFileSync(path.join(from, "notify-state.json.99.abcd.tmp"), "{");
  writeFileSync(path.join(from, "watch.spawn.lock"), "");
  mkdirSync(path.join(from, "my-checkout", "lib"), { recursive: true });
  writeFileSync(path.join(from, "my-checkout", "lib", "x.js"), "export {};\n");
}

/** Every file under dir with its content, relative paths sorted. */
function snapshot(dir) {
  const out = {};
  const walk = (d, rel) => {
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      const r = path.join(rel, ent.name);
      if (ent.isDirectory()) walk(path.join(d, ent.name), r);
      else out[r] = readFileSync(path.join(d, ent.name), "utf8");
    }
  };
  walk(dir, "");
  return out;
}

const run = (h, deps = {}) => {
  const secured = [];
  const result = migrateLegacyData({
    from: h.from,
    to: h.to,
    now: () => NOW,
    secureSecretFile: (f) => secured.push(path.basename(f)),
    ...deps,
  });
  return { result, secured };
};

describe("data dir migration from ~/.t3/bots", () => {
  it("fresh install: nothing to move, nothing created", () => {
    const home = mkdtempSync(path.join(tmpdir(), "gd-migrate-fresh-"));
    const h = { from: path.join(home, ".t3", "bots"), to: path.join(home, ".grokbot-dispatcher") };
    assert.deepEqual(run(h).result, { migrated: false, reason: "no-legacy-data" });
    assert.equal(existsSync(h.to), false);
    // T3 itself installed (its own folders) but no bot state yet: still nothing.
    mkdirSync(path.join(home, ".t3", "userdata"), { recursive: true });
    mkdirSync(h.from);
    assert.deepEqual(run(h).result, { migrated: false, reason: "no-legacy-data" });
    assert.equal(existsSync(h.to), false);
  });

  it("old only: copies every state file byte for byte, leaves the old files and adds the note", () => {
    const h = legacyHome();
    addNoise(h.from);
    const before = snapshot(h.from);
    const { result, secured } = run(h);
    assert.equal(result.migrated, true);
    assert.deepEqual(result.files, Object.keys(h.files).sort());
    assert.deepEqual(snapshot(h.to), Object.fromEntries(Object.keys(h.files).sort().map((k) => [k, h.files[k]])));
    // Times kept (the watcher reads a corrupt state file's write time as its cutoff).
    assert.equal(statSync(path.join(h.to, "notify-state.json")).mtimeMs, OLD_MTIME.getTime());
    // Secrets get a user-only ACL again.
    assert.deepEqual(secured.sort(), ["grok.token", "notify.json"]);
    // The old folder: every file as it was, plus the note naming the new place.
    const after = snapshot(h.from);
    const note = after[MOVED_NOTE];
    delete after[MOVED_NOTE];
    assert.deepEqual(after, before);
    assert.ok(note.includes(h.to) && note.includes(NOW.toISOString()), note);
    // No staging folder is left next to the data dir.
    assert.deepEqual(readdirSync(path.dirname(h.to)).filter((n) => n.includes(".migrating-")), []);
  });

  it("both present: the data dir wins and neither folder is touched", () => {
    const h = legacyHome();
    mkdirSync(h.to);
    writeFileSync(path.join(h.to, "grok.threads.json"), '{"threads":[]}\n');
    const before = { from: snapshot(h.from), to: snapshot(h.to) };
    assert.deepEqual(run(h).result, { migrated: false, reason: "exists" });
    assert.deepEqual({ from: snapshot(h.from), to: snapshot(h.to) }, before);
    assert.equal(existsSync(path.join(h.from, MOVED_NOTE)), false);
  });

  it("partial old folder: copies just the files that are there", () => {
    const h = legacyHome({ "grok.token": "aaaaaaaaaaaaaaaaaaaa.bbbbbbbbbbbbbbbbbbbb\n", "watch.log": "x\n" });
    const { result } = run(h);
    assert.equal(result.migrated, true);
    assert.deepEqual(snapshot(h.to), h.files);
  });

  it("partial earlier run: an empty data dir counts as missing, and a dead run's staging folder is cleared", () => {
    const h = legacyHome();
    mkdirSync(h.to);
    const dead = `${h.to}.migrating-1-dead`;
    const live = `${h.to}.migrating-2-live`;
    for (const dir of [dead, live]) {
      mkdirSync(dir);
      writeFileSync(path.join(dir, "grok.token"), "half");
    }
    const old = new Date(NOW.getTime() - 60 * 60_000);
    utimesSync(dead, old, old);
    utimesSync(live, NOW, NOW);
    const { result } = run(h);
    assert.equal(result.migrated, true);
    assert.equal(readFileSync(path.join(h.to, "grok.threads.json"), "utf8"), h.files["grok.threads.json"]);
    assert.equal(existsSync(dead), false, "a staging folder older than 10 minutes is a dead run's");
    assert.equal(existsSync(live), true, "a fresh one may belong to a migration still running");
  });

  it("a failed copy leaves no data dir, no staging folder and no note; the next run starts over", () => {
    const h = legacyHome();
    const before = snapshot(h.from);
    assert.throws(
      () => run(h, { secureSecretFile: () => { throw new Error("icacls failed"); } }),
      (e) => /Could not copy this tool's data/.test(e.message) && e.message.includes("icacls failed") && e.message.includes(h.from),
    );
    assert.equal(existsSync(h.to), false);
    assert.deepEqual(readdirSync(path.dirname(h.to)).filter((n) => n.includes(".migrating-")), []);
    assert.deepEqual(snapshot(h.from), before);
    assert.equal(run(h).result.migrated, true);
  });

  it("another process finishing first wins: this one discards its copy", () => {
    const h = legacyHome();
    let raced = false;
    const { result } = run(h, {
      secureSecretFile: () => {
        if (raced) return;
        raced = true;
        mkdirSync(h.to);
        writeFileSync(path.join(h.to, "winner.json"), "{}");
      },
    });
    assert.deepEqual(result, { migrated: false, reason: "exists" });
    assert.deepEqual(snapshot(h.to), { "winner.json": "{}" });
    assert.deepEqual(readdirSync(path.dirname(h.to)).filter((n) => n.includes(".migrating-")), []);
  });

  it("does nothing when the data dir is pointed at the old folder", () => {
    const h = legacyHome();
    assert.deepEqual(run(h, { to: h.from }).result, { migrated: false, reason: "same-dir" });
    assert.equal(existsSync(path.join(h.from, MOVED_NOTE)), false);
  });

  it("lists only state files: no locks, temp files, note or other folders", () => {
    const h = legacyHome();
    addNoise(h.from);
    writeFileSync(path.join(h.from, MOVED_NOTE), "x");
    assert.deepEqual(legacyStateFiles(h.from), Object.keys(h.files).sort());
  });

  it("GROKBOT_DISPATCHER_HOME moves the data dir; the default is ~/.grokbot-dispatcher", () => {
    assert.equal(dataDir({ GROKBOT_DISPATCHER_HOME: path.resolve("C:/data/gd") }), path.resolve("C:/data/gd"));
    assert.equal(path.basename(dataDir({})), ".grokbot-dispatcher");
  });

  it("the CLI migrates on its first command, also when called through the legacy t3bot alias", () => {
    for (const entry of ["t3bot.mjs", "grokbot-dispatcher.mjs"]) {
      const h = legacyHome();
      const env = { ...process.env, HOME: h.home, USERPROFILE: h.home, GROKBOT_DISPATCHER_NO_WATCH: "1" };
      delete env.GROKBOT_DISPATCHER_HOME;
      const r = spawnSync(process.execPath, [path.join(ROOT, "bin", entry), "notify", "list"], { env, encoding: "utf8" });
      const out = JSON.parse(r.stdout);
      assert.equal(out.ok, true, r.stdout + r.stderr);
      assert.equal(out.configPath, path.join(h.to, "notify.json"));
      assert.deepEqual(out.bots.map((b) => b.bot ?? b.name), ["grok"]);
      assert.equal(readFileSync(path.join(h.to, "grok.threads.json"), "utf8"), h.files["grok.threads.json"]);
      assert.ok(existsSync(path.join(h.from, MOVED_NOTE)));
      assert.equal(r.stderr, "", "nothing on stderr (PowerShell callers may treat it as an error)");
    }
  });
});

describe("a watcher still running from ~/.t3/bots", () => {
  const bin = path.resolve("C:/x/grokbot-dispatcher/bin/grokbot-dispatcher.mjs");
  const NOW_MS = Date.parse("2026-10-27T10:00:00.000Z");
  const setup = (info) => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-legacy-watch-"));
    const legacyPidFile = path.join(dir, "watch.pid.json");
    writeFileSync(legacyPidFile, JSON.stringify({ pid: 4242, heartbeatAt: new Date(NOW_MS - 5000).toISOString(), lastPollAt: "2026-10-27T09:59:50.000Z", ...info }));
    const killed = [];
    const deps = {
      legacyPidFile,
      lastFile: path.join(dir, "new", "watch.last.json"),
      binPath: bin,
      nowMs: NOW_MS,
      kill: (pid, sig) => {
        if (sig !== 0) killed.push(pid);
      },
    };
    return { deps, killed, before: readFileSync(legacyPidFile, "utf8"), legacyPidFile };
  };

  it("is stopped when this checkout started it (legacy t3bot entry), and the new watcher catches up from it", () => {
    const s = setup({ binPath: "C:/x/grokbot-dispatcher/bin/t3bot.mjs" });
    assert.deepEqual(retireLegacyWatcher(s.deps), { retired: true, pid: 4242 });
    assert.deepEqual(s.killed, [4242]);
    assert.equal(JSON.parse(readFileSync(s.deps.lastFile, "utf8")).lastPollAt, "2026-10-27T09:59:50.000Z");
    assert.equal(readFileSync(s.legacyPidFile, "utf8"), s.before, "the old pid file is left as it was");
  });

  it("is left alone when another checkout started it, or when it is not running", () => {
    const other = setup({ binPath: "C:/elsewhere/bin/t3bot.mjs" });
    assert.equal(retireLegacyWatcher(other.deps).reason, "other-checkout");
    const stale = setup({ binPath: "C:/x/grokbot-dispatcher/bin/t3bot.mjs", heartbeatAt: new Date(NOW_MS - 10 * 60_000).toISOString() });
    assert.equal(retireLegacyWatcher(stale.deps).reason, "not-running");
    assert.deepEqual([...other.killed, ...stale.killed], []);
  });
});
