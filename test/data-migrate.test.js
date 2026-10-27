import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MIGRATION_RECORD, MOVED_NOTE, legacyStateFiles, migrateLegacyData } from "../lib/data-migrate.js";
import { dataDir, watchDir } from "../lib/paths.js";
import { legacyWatchersRunning, recordLastWatcher, retireLegacyWatcher, retireLegacyWatchers, spawnWatcherDetached } from "../lib/watcher.js";
import { cliEnv } from "./cli-env.js";
import { secureSecretFile } from "../lib/auth.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const NOW = new Date("2026-10-27T10:00:00.000Z");
const OLD_MTIME = new Date("2026-10-01T08:00:00.000Z");
const PID_RECORD = { pid: 4242, startedAt: "2026-10-01T00:00:00.000Z", heartbeatAt: "2026-10-27T09:59:00.000Z", lastPollAt: "2026-10-27T09:59:00.000Z" };

/** A home with the old ~/.t3/bots layout: state files, the watcher's pid file and its dry-run folder. */
function legacyHome(files = null, { pid = true } = {}) {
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
    "watch.last.json": '{"pid":4000,"lastPollAt":"2026-09-30T00:00:00.000Z"}\n',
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
  if (pid) writeFileSync(path.join(from, "watch.pid.json"), JSON.stringify(PID_RECORD));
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

const stagingLeft = (h) => readdirSync(path.dirname(h.to)).filter((n) => n.includes(".migrating-"));

const run = (h, deps = {}) => {
  const secured = [];
  const retired = [];
  const result = migrateLegacyData({
    from: h.from,
    to: h.to,
    now: () => NOW,
    secureSecretFile: (f) => {
      secured.push(path.basename(f));
      return true;
    },
    retireLegacyWatcher: (opts) => {
      // What a full copy made before the stop holds.
      const parent = path.dirname(h.to);
      const staged = readdirSync(parent).filter((n) => n.includes(".migrating-")).flatMap((n) => readdirSync(path.join(parent, n)));
      retired.push({ ...opts, staged });
      deps.onStop?.(opts);
      return deps.stopResult ?? { retired: false, reason: "not-running" };
    },
    // No pid is alive (so nothing is waited for) unless a test says otherwise.
    kill: () => {
      throw Object.assign(new Error("gone"), { code: "ESRCH" });
    },
    ...deps,
  });
  return { result, secured, retired };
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
    const { result, secured, retired } = run(h);
    assert.equal(result.migrated, true);
    assert.deepEqual(result.files, Object.keys(h.files).sort());
    const copied = snapshot(h.to);
    const last = JSON.parse(copied["watch.last.json"]);
    delete copied["watch.last.json"];
    // A record of the migration in the data dir.
    const record = JSON.parse(copied[MIGRATION_RECORD]);
    delete copied[MIGRATION_RECORD];
    assert.deepEqual(record, { from: h.from, at: NOW.toISOString(), files: Object.keys(h.files).sort(), unsecured: [] });
    const expected = Object.fromEntries(Object.keys(h.files).sort().map((k) => [k, h.files[k]]));
    delete expected["watch.last.json"];
    assert.deepEqual(copied, expected);
    // The pid file is not copied; what that watcher had seen (newer than the old watch.last.json) is.
    assert.equal(existsSync(path.join(h.to, "watch.pid.json")), false);
    assert.deepEqual({ pid: last.pid, lastPollAt: last.lastPollAt }, { pid: 4242, lastPollAt: PID_RECORD.lastPollAt });
    // Times kept (the watcher reads a corrupt state file's write time as its cutoff).
    assert.equal(statSync(path.join(h.to, "notify-state.json")).mtimeMs, OLD_MTIME.getTime());
    // Secrets get a user-only ACL again.
    assert.deepEqual(secured.sort(), ["grok.token", "notify.json"]);
    // Both old watchers (main and dry run) were asked to stop, once a full copy had worked.
    assert.deepEqual(retired.map((r) => r.legacyPidFile), [path.join(h.from, "watch.pid.json"), path.join(h.from, "watch-dry-run", "watch.pid.json")]);
    for (const r of retired) {
      assert.ok(r.staged.includes("grok.token"));
      assert.equal(r.mayStop, true);
    }
    assert.deepEqual(result.stopped, [], "none was running");
    // The old folder: every file as it was, plus the note naming the new place.
    const after = snapshot(h.from);
    const note = after[MOVED_NOTE];
    delete after[MOVED_NOTE];
    assert.deepEqual(after, before);
    assert.ok(note.includes(h.to) && note.includes(NOW.toISOString()), note);
    assert.deepEqual(stagingLeft(h), []);
  });

  it("keeps the copied watch.last.json when it is newer than the old pid file", () => {
    const h = legacyHome({ "watch.last.json": '{"pid":5,"lastPollAt":"2026-10-27T09:59:30.000Z"}\n' });
    run(h);
    assert.equal(readFileSync(path.join(h.to, "watch.last.json"), "utf8"), h.files["watch.last.json"]);
  });

  it("both present: the data dir wins and neither folder is touched", () => {
    const h = legacyHome();
    mkdirSync(h.to);
    writeFileSync(path.join(h.to, "grok.threads.json"), '{"threads":[]}\n');
    const before = { from: snapshot(h.from), to: snapshot(h.to) };
    const { result, retired } = run(h);
    assert.deepEqual(result, { migrated: false, reason: "exists" });
    assert.deepEqual(retired, []);
    assert.deepEqual({ from: snapshot(h.from), to: snapshot(h.to) }, before);
    assert.equal(existsSync(path.join(h.from, MOVED_NOTE)), false);
  });

  it("partial old folder: copies just the files that are there", () => {
    const h = legacyHome({ "grok.token": "aaaaaaaaaaaaaaaaaaaa.bbbbbbbbbbbbbbbbbbbb\n", "watch.log": "x\n" }, { pid: false });
    const { result } = run(h);
    assert.equal(result.migrated, true);
    const copied = snapshot(h.to);
    delete copied[MIGRATION_RECORD];
    assert.deepEqual(copied, h.files);
  });

  it("partial earlier run: an empty data dir counts as missing, and staging folders a dead run left (copied tokens) are removed", () => {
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
    // With the migration lock held, no other migration is running: every one is a dead run's.
    assert.equal(existsSync(dead), false);
    assert.equal(existsSync(live), false);
  });

  it("a failed copy leaves no data dir, no staging folder and no note; the next run starts over", () => {
    const h = legacyHome();
    const before = snapshot(h.from);
    assert.throws(
      () => run(h, { secureSecretFile: () => { throw new Error("icacls crashed"); } }),
      (e) => /Could not copy this tool's data/.test(e.message) && e.message.includes("icacls crashed") && e.message.includes(h.from),
    );
    assert.equal(existsSync(h.to), false);
    assert.deepEqual(stagingLeft(h), []);
    assert.deepEqual(snapshot(h.from), before);
    assert.equal(run(h).result.migrated, true);
  });

  it("a secret that can't be restricted to the user is still copied (with its home's ACL, as `auth` does) and reported", () => {
    const h = legacyHome();
    const { result } = run(h, { secureSecretFile: () => false });
    assert.equal(result.migrated, true);
    assert.deepEqual(result.unsecured.sort(), ["grok.token", "notify.json"]);
    assert.equal(readFileSync(path.join(h.to, "grok.token"), "utf8"), h.files["grok.token"]);
  });

  it("a failing copy fails the migration, putting nothing in place", () => {
    const h = legacyHome();
    const boom = () => {
      throw new Error("disk full");
    };
    assert.throws(() => run(h, { secureSecretFile: boom }), /Could not copy .*disk full\. Nothing was put in place and the files in .* are still there/);
    assert.equal(existsSync(h.to), false);
    assert.deepEqual(stagingLeft(h), []);
  });

  it("stops the old watcher only after a full copy worked, then copies the files as it left them", () => {
    // A failing copy: no watcher was asked to stop, so it keeps running.
    const failing = legacyHome();
    const asked = [];
    const boom = () => {
      throw new Error("disk full");
    };
    assert.throws(() => run(failing, { secureSecretFile: boom, onStop: (o) => asked.push(o) }));
    assert.deepEqual(asked, []);
    // A stopped watcher's last writes (made while it stopped) are in the copy.
    const h = legacyHome();
    const onStop = (o) => {
      if (!o.legacyPidFile.includes("watch-dry-run")) writeFileSync(path.join(h.from, "notify-state.json"), '{"final":true}\n');
    };
    const stopResult = { retired: true, pid: 4242 };
    const { result } = run(h, { onStop, stopResult });
    assert.deepEqual(result.stopped, ["", "watch-dry-run"]);
    assert.equal(readFileSync(path.join(h.to, "notify-state.json"), "utf8"), '{"final":true}\n');
    assert.deepEqual(stagingLeft(h), []);
  });

  it("another process finishing first wins: this one discards its copy", () => {
    const h = legacyHome();
    let raced = false;
    const { result } = run(h, {
      secureSecretFile: () => {
        if (!raced) {
          raced = true;
          mkdirSync(h.to);
          writeFileSync(path.join(h.to, "winner.json"), "{}");
        }
        return true;
      },
    });
    assert.deepEqual(result, { migrated: false, reason: "exists", stopped: [], startWatcher: false });
    assert.deepEqual(snapshot(h.to), { "winner.json": "{}" });
    assert.deepEqual(stagingLeft(h), []);
  });

  it("fails, putting nothing in place, when the old watcher may not be stopped (an isolated watch dir)", () => {
    for (const [stopResult, re] of [
      [{ retired: false, reason: "would-stop", pid: 4242 }, /\(pid 4242\) must stop first; run a command without GROKBOT_DISPATCHER_WATCH_DIR once/],
    ]) {
      const h = legacyHome();
      const before = snapshot(h.from);
      assert.throws(() => run(h, { stopResult }), re);
      assert.equal(existsSync(h.to), false);
      assert.deepEqual(stagingLeft(h), []);
      assert.deepEqual(snapshot(h.from), before);
    }
  });

  it("a stopped old watcher's catch-up point is kept at once, so a failure (or a killed command) doesn't lose it", () => {
    const h = legacyHome();
    const info = { ...PID_RECORD, lastPollAt: "2026-10-27T09:59:58.000Z" };
    const busy = () => {
      throw Object.assign(new Error("busy"), { code: "EBUSY" });
    };
    assert.throws(() => run(h, { stopResult: { retired: true, pid: 4242, info }, renameSync: busy }), /Could not copy .*busy/);
    assert.equal(existsSync(h.to), false);
    assert.equal(JSON.parse(readFileSync(path.join(h.from, "watch.last.json"), "utf8")).lastPollAt, info.lastPollAt);
    // The next try carries it into the new folder.
    run(h);
    assert.equal(JSON.parse(readFileSync(path.join(h.to, "watch.last.json"), "utf8")).lastPollAt, info.lastPollAt);
  });

  it("asks the caller to start the new watcher when the old version ran one, also after an earlier failed try", () => {
    const stopped = legacyHome();
    assert.equal(run(stopped, { stopResult: { retired: true, pid: 4242, info: PID_RECORD } }).result.startWatcher, true);
    // An earlier try stopped it and failed: its pid file is gone, its (marked) record is in watch.last.json.
    const retried = legacyHome(null, { pid: false });
    writeFileSync(path.join(retried.from, "watch.last.json"), JSON.stringify({ ...PID_RECORD, stoppedBy: "grokbot-dispatcher-migration" }));
    assert.equal(run(retried).result.startWatcher, true);
    // The user stopped it (`watch --stop` of the old version): it stays stopped.
    const userStopped = legacyHome(null, { pid: false });
    assert.equal(run(userStopped).result.startWatcher, false);
    // Never ran one (only the dry-run watcher's files): nothing to start.
    const never = legacyHome({ "grok.token": "aaaaaaaaaaaaaaaaaaaa.bbbbbbbbbbbbbbbbbbbb\n" }, { pid: false });
    assert.equal(run(never).result.startWatcher, false);
  });

  it("an isolated watch dir with an old watcher running fails before copying anything", () => {
    const h = legacyHome();
    let secured = 0;
    const would = { retired: false, reason: "would-stop", pid: 4242 };
    assert.throws(() => run(h, { mayStopWatcher: false, stopResult: would, secureSecretFile: () => ++secured > 0 }), /must stop first/);
    assert.equal(secured, 0);
  });

  it("one migration at a time: another command's migration holds this one off", () => {
    const h = legacyHome();
    const lockPath = path.join(h.home, "migrate");
    writeFileSync(`${lockPath}.lock`, `${process.pid}:other`);
    assert.throws(() => run(h, { lockPath, lockWaitMs: 50 }), /locked by another grokbot-dispatcher process/);
    assert.equal(existsSync(h.to), false);
  });

  it("fails when an old watcher's pid file can't be removed: it would wake bots next to the new watcher", () => {
    const h = legacyHome();
    assert.throws(() => run(h, { stopResult: { retired: false, reason: "error: EPERM" } }), /could not be stopped \(EPERM\); end it/);
    assert.equal(existsSync(h.to), false);
  });

  it("a rename that keeps failing puts the user's empty data folder back", () => {
    const h = legacyHome();
    mkdirSync(h.to);
    const busy = () => {
      throw Object.assign(new Error("busy"), { code: "EBUSY" });
    };
    assert.throws(() => run(h, { renameSync: busy }), /busy/);
    assert.equal(statSync(h.to).isDirectory(), true);
  });

  it("a data dir holding only OS folder metadata counts as empty", () => {
    const h = legacyHome();
    mkdirSync(h.to);
    writeFileSync(path.join(h.to, ".DS_Store"), "x");
    writeFileSync(path.join(h.to, "desktop.ini"), "x");
    assert.equal(run(h).result.migrated, true);
    assert.equal(readFileSync(path.join(h.to, "grok.token"), "utf8"), h.files["grok.token"]);
  });

  it("a data dir that is a link to nothing fails clearly", { skip: process.platform === "win32" }, () => {
    const h = legacyHome();
    symlinkSync(path.join(h.home, "not-there"), h.to);
    assert.throws(() => run(h), /The data folder .* can't be used: it links to .*not-there, which doesn't exist/);
  });

  it("the migration's marker in the old watch.last.json is cleared once the move is done", () => {
    const h = legacyHome(null, { pid: false });
    const last = path.join(h.from, "watch.last.json");
    writeFileSync(last, JSON.stringify({ ...PID_RECORD, stoppedBy: "grokbot-dispatcher-migration" }));
    assert.equal(run(h).result.startWatcher, true);
    assert.equal(JSON.parse(readFileSync(last, "utf8")).stoppedBy, undefined);
    // Copying again later (README) doesn't restart a watcher the user stopped meanwhile.
    rmSync(h.to, { recursive: true });
    rmSync(path.join(h.from, MOVED_NOTE));
    assert.equal(run(h).result.startWatcher, false);
  });

  it("an old folder path that is a file holds no old data", () => {
    const home = mkdtempSync(path.join(tmpdir(), "gd-migrate-file-"));
    mkdirSync(path.join(home, ".t3"));
    writeFileSync(path.join(home, ".t3", "bots"), "x");
    assert.deepEqual(run({ from: path.join(home, ".t3", "bots"), to: path.join(home, ".grokbot-dispatcher") }).result, { migrated: false, reason: "no-legacy-data" });
  });

  it("copies again when a watcher that was running is stopped by another command meanwhile", () => {
    const h = legacyHome();
    writeFileSync(path.join(h.from, "watch.pid.json"), JSON.stringify({ ...PID_RECORD, heartbeatAt: new Date().toISOString() }));
    const onStop = (o) => {
      if (o.legacyPidFile.includes("watch-dry-run")) return;
      // The other command removed its pid file just now; it wrote its last state as it stopped.
      rmSync(o.legacyPidFile);
      writeFileSync(path.join(h.from, "notify-state.json"), '{"final":true}\n');
    };
    // Alive when checked before the copy; the other command's stop is what this one finds.
    const { result } = run(h, { onStop, kill: () => {}, exitWaitMs: 0 });
    assert.deepEqual(result.stopped, []);
    assert.equal(readFileSync(path.join(h.to, "notify-state.json"), "utf8"), '{"final":true}\n');
  });

  it("copies again only what changed while the watcher stopped: the rest is linked from the first copy", () => {
    const h = legacyHome();
    const onStop = (o) => {
      if (!o.legacyPidFile.includes("watch-dry-run")) writeFileSync(path.join(h.from, "notify-state.json"), '{"final":true}\n');
    };
    const { result, secured } = run(h, { onStop, stopResult: { retired: true, pid: 4242 } });
    assert.equal(result.migrated, true);
    assert.equal(readFileSync(path.join(h.to, "notify-state.json"), "utf8"), '{"final":true}\n');
    assert.equal(readFileSync(path.join(h.to, "grok.token"), "utf8"), h.files["grok.token"]);
    assert.deepEqual(secured.sort(), ["grok.token", "notify.json"], "unchanged secrets were not copied (or restricted) twice");
    assert.deepEqual(stagingLeft(h), []);
  });

  it("removes a pid file a heartbeat wrote back just as it was removed, then waits for the exit", () => {
    const h = legacyHome();
    const pidFile = path.join(h.from, "watch.pid.json");
    // The stop "lost the race": the pid file is still (again) there, and the watcher runs while it is.
    const info = { ...PID_RECORD, heartbeatAt: new Date().toISOString() };
    writeFileSync(pidFile, JSON.stringify(info));
    const kill = (pid, sig) => {
      if (sig === 0 && pid === 4242 && existsSync(pidFile)) return;
      throw Object.assign(new Error("gone"), { code: "ESRCH" });
    };
    const retire = (o) => (o.legacyPidFile === pidFile ? { retired: true, pid: 4242, info } : { retired: false, reason: "not-running" });
    const { result } = run(h, { retireLegacyWatcher: retire, kill, exitWaitMs: 5000 });
    assert.deepEqual(result.stopped, [""]);
    assert.equal(existsSync(pidFile), false);
  });

  it("copies a symlinked state file's content", { skip: process.platform === "win32" }, () => {
    const h = legacyHome();
    const real = path.join(h.home, "dotfiles-notify.json");
    writeFileSync(real, '{"bots":{}}\n');
    rmSync(path.join(h.from, "notify.json"));
    symlinkSync(real, path.join(h.from, "notify.json"));
    run(h);
    assert.equal(readFileSync(path.join(h.to, "notify.json"), "utf8"), '{"bots":{}}\n');
  });

  it("a data dir that is a link to the old folder counts as the old folder", () => {
    const h = legacyHome();
    symlinkSync(h.from, h.to, "junction");
    assert.equal(run(h).result.migrated, false);
    assert.equal(existsSync(path.join(h.from, MOVED_NOTE)), false);
    const stops = retireLegacyWatchers({ from: h.from, to: h.to, retireOne: () => assert.fail("nothing to stop") });
    assert.deepEqual(stops.map((s) => s.reason), ["same-dir"]);
  });

  it("keeps the first copy when the copy after the stop fails: complete, only without the last writes", () => {
    const h = legacyHome();
    let secured = 0;
    const onStop = (o) => {
      if (o.legacyPidFile.includes("watch-dry-run")) return;
      writeFileSync(path.join(h.from, "notify-state.json"), '{"final":true}\n');
      writeFileSync(path.join(h.from, "grok.token"), "cccccccccccccccccccc.dddddddddddddddddddd\n");
    };
    // The changed token is copied again, and that copy fails.
    const secureSecretFile = () => {
      if (++secured > 2) throw new Error("disk full");
      return true;
    };
    const { result } = run(h, { onStop, stopResult: { retired: true, pid: 4242 }, secureSecretFile });
    assert.equal(result.migrated, true);
    assert.equal(readFileSync(path.join(h.to, "notify-state.json"), "utf8"), h.files["notify-state.json"]);
    assert.equal(readFileSync(path.join(h.to, "grok.token"), "utf8"), h.files["grok.token"]);
    assert.deepEqual(stagingLeft(h), []);
  });

  it("carries a dry-run watcher's last-seen times into its folder", () => {
    const h = legacyHome();
    writeFileSync(path.join(h.from, "watch-dry-run", "watch.pid.json"), JSON.stringify({ ...PID_RECORD, pid: 77 }));
    run(h);
    assert.equal(JSON.parse(readFileSync(path.join(h.to, "watch-dry-run", "watch.last.json"), "utf8")).pid, 77);
  });

  it("an isolated GROKBOT_DISPATCHER_WATCH_DIR may not stop the real watcher", () => {
    const prev = process.env.GROKBOT_DISPATCHER_WATCH_DIR;
    process.env.GROKBOT_DISPATCHER_WATCH_DIR = path.join(tmpdir(), "gd-iso");
    try {
      const h = legacyHome();
      assert.equal(run(h).retired[0].mayStop, false);
    } finally {
      if (prev === undefined) delete process.env.GROKBOT_DISPATCHER_WATCH_DIR;
      else process.env.GROKBOT_DISPATCHER_WATCH_DIR = prev;
    }
  });

  it("copies only once: a later empty data dir (another GROKBOT_DISPATCHER_HOME, a reset) starts empty", () => {
    const h = legacyHome();
    assert.equal(run(h).result.migrated, true);
    const other = path.join(h.home, "other-instance");
    assert.deepEqual(run({ ...h, to: other }).result, { migrated: false, reason: "moved-before" });
    assert.equal(existsSync(other), false);
    rmSync(h.to, { recursive: true });
    assert.deepEqual(run(h).result, { migrated: false, reason: "moved-before" }, "a reset of the first one too");
    // Copying again on purpose: without the note it does.
    rmSync(path.join(h.from, MOVED_NOTE));
    assert.equal(run({ ...h, to: other }).result.migrated, true);
  });

  it("a data dir path that can't be read as a folder fails clearly instead of being skipped", () => {
    const h = legacyHome();
    writeFileSync(h.to, "not a folder");
    assert.throws(() => run(h), /The data folder .* can't be used: .*Point GROKBOT_DISPATCHER_HOME at a folder/);
  });

  it("does nothing when the data dir is pointed at the old folder", () => {
    const h = legacyHome();
    // It holds the data already (and an empty old folder is the same folder).
    assert.deepEqual(run(h, { to: h.from }).result, { migrated: false, reason: "exists" });
    assert.equal(existsSync(path.join(h.from, MOVED_NOTE)), false);
    const empty = mkdtempSync(path.join(tmpdir(), "gd-same-"));
    assert.deepEqual(run({ from: empty, to: empty }).result, { migrated: false, reason: "same-dir" });
  });

  it("lists only state files: no locks, temp files, pid files, note or other folders", () => {
    const h = legacyHome();
    addNoise(h.from);
    writeFileSync(path.join(h.from, "watch-dry-run", "watch.pid.json"), "{}");
    writeFileSync(path.join(h.from, MOVED_NOTE), "x");
    assert.deepEqual(legacyStateFiles(h.from), Object.keys(h.files).sort());
  });

  it("GROKBOT_DISPATCHER_HOME moves the data dir; the default is ~/.grokbot-dispatcher", () => {
    assert.equal(dataDir({ GROKBOT_DISPATCHER_HOME: path.resolve("C:/data/gd") }), path.resolve("C:/data/gd"));
    assert.equal(path.basename(dataDir({})), ".grokbot-dispatcher");
  });

  it("the CLI migrates on its first command, also when called through the legacy t3bot alias", () => {
    for (const entry of ["t3bot.mjs", "grokbot-dispatcher.mjs"]) {
      // No heartbeat in the pid file: no live watcher, so nothing is stopped.
      const h = legacyHome();
      writeFileSync(path.join(h.from, "watch.pid.json"), JSON.stringify({ pid: 4242 }));
      const env = cliEnv(h.home);
      const r = spawnSync(process.execPath, [path.join(ROOT, "bin", entry), "notify", "list"], { env, encoding: "utf8" });
      const out = JSON.parse(r.stdout);
      assert.equal(out.ok, true, r.stdout + r.stderr);
      assert.equal(out.configPath, path.join(h.to, "notify.json"));
      assert.deepEqual(out.notices, [`Copied this tool's data from ${h.from} to ${h.to} (the old files stay where they were).`]);
      assert.deepEqual(out.bots.map((b) => b.bot), ["grok"]);
      assert.equal(readFileSync(path.join(h.to, "grok.threads.json"), "utf8"), h.files["grok.threads.json"]);
      assert.ok(existsSync(path.join(h.from, MOVED_NOTE)));
      assert.equal(r.stderr, "", "nothing on stderr (PowerShell callers may treat it as an error)");
    }
  });
});

describe("a watcher still running from ~/.t3/bots", () => {
  const NOW_MS = Date.parse("2026-10-27T10:00:00.000Z");
  const setup = (info = {}) => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-legacy-watch-"));
    const legacyPidFile = path.join(dir, "watch.pid.json");
    const record = { pid: 4242, startedAt: "2026-10-27T08:00:00.000Z", heartbeatAt: new Date(NOW_MS - 5000).toISOString(), lastPollAt: "2026-10-27T09:59:50.000Z", binPath: "C:/x/old-checkout/bin/t3bot.mjs", ...info };
    for (const k of Object.keys(record)) if (record[k] === undefined) delete record[k];
    writeFileSync(legacyPidFile, JSON.stringify(record));
    const signals = [];
    const deps = {
      legacyPidFile,
      nowMs: NOW_MS,
      // Only probes: nothing is ever killed.
      kill: (pid, sig) => {
        signals.push(sig);
        if (sig !== 0) throw new Error("killed");
      },
    };
    return { dir, legacyPidFile, record, signals, deps };
  };

  it("is stopped like `watch --stop`: its pid file is removed (it then exits on its own), nothing is killed", () => {
    const s = setup();
    writeFileSync(path.join(s.dir, "notify-state.json"), "{}");
    assert.deepEqual(retireLegacyWatcher(s.deps), { retired: true, pid: 4242, info: s.record });
    assert.equal(existsSync(s.legacyPidFile), false);
    assert.ok(s.signals.every((sig) => sig === 0), "only liveness probes");
    // The new watcher catches up from what it had seen; the old folder's other files stay.
    assert.equal(readFileSync(path.join(s.dir, "notify-state.json"), "utf8"), "{}");
  });

  it("works for a watcher from any checkout, also one whose pid file doesn't name it", () => {
    for (const binPath of ["C:/elsewhere/bin/t3bot.mjs", undefined]) {
      const s = setup({ binPath });
      assert.equal(retireLegacyWatcher(s.deps).retired, true);
    }
  });

  it("a second command finds nothing to stop, and a reused pid is never at risk", () => {
    const s = setup();
    retireLegacyWatcher(s.deps);
    assert.deepEqual(retireLegacyWatcher(s.deps), { retired: false, reason: "not-running" });
    assert.ok(s.signals.every((sig) => sig === 0));
  });

  it("is left alone when its process is gone; one that slept (stale heartbeat, still alive) is stopped", () => {
    const gone = setup();
    gone.deps.kill = () => {
      throw Object.assign(new Error("gone"), { code: "ESRCH" });
    };
    assert.deepEqual(retireLegacyWatcher(gone.deps), { retired: false, reason: "not-running" });
    assert.ok(existsSync(gone.legacyPidFile), "a dead watcher's pid file stays (the migration carries what it had seen)");
    const slept = setup({ heartbeatAt: new Date(NOW_MS - 10 * 60_000).toISOString() });
    assert.equal(retireLegacyWatcher(slept.deps).retired, true);
    assert.equal(existsSync(slept.legacyPidFile), false);
  });

  it("with mayStop false only says it would stop it", () => {
    const s = setup();
    assert.deepEqual(retireLegacyWatcher({ ...s.deps, mayStop: false }), { retired: false, reason: "would-stop", pid: 4242, info: s.record });
    assert.ok(existsSync(s.legacyPidFile));
  });

  it("keepNewer: an older watcher's record does not set a newer catch-up point back", () => {
    const lastFile = path.join(mkdtempSync(path.join(tmpdir(), "gd-last-")), "watch.last.json");
    // No seen time on either side: written (with its marker).
    writeFileSync(lastFile, JSON.stringify({ pid: 7 }));
    recordLastWatcher({ pid: 8 }, { lastFile, keepNewer: true, stoppedBy: "x" });
    assert.equal(JSON.parse(readFileSync(lastFile, "utf8")).stoppedBy, "x");
    writeFileSync(lastFile, JSON.stringify({ pid: 9000, lastPollAt: "2026-10-27T09:59:59.000Z" }));
    recordLastWatcher({ pid: 1, lastPollAt: "2026-10-27T09:00:00.000Z" }, { lastFile, keepNewer: true });
    assert.equal(JSON.parse(readFileSync(lastFile, "utf8")).pid, 9000);
    // Without keepNewer (`watch --stop` of the current watcher) it is written as before.
    recordLastWatcher({ pid: 1, lastPollAt: "2026-01-01T00:00:00.000Z" }, { lastFile });
    assert.equal(JSON.parse(readFileSync(lastFile, "utf8")).pid, 1);
  });

  it("retires both old watchers, naming each one's folder, and lists the ones still running", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-legacy-both-"));
    const from = path.join(dir, "old");
    const to = path.join(dir, "new");
    // No old pid file: nothing to look at.
    assert.deepEqual(retireLegacyWatchers({ from, to, retireOne: () => assert.fail("not called") }), []);
    mkdirSync(path.join(from, "watch-dry-run"), { recursive: true });
    writeFileSync(path.join(from, "watch.pid.json"), "{}");
    const seen = [];
    const results = retireLegacyWatchers({ from, to, retireOne: (o) => (seen.push(o), { retired: false, reason: "not-running" }) });
    assert.deepEqual(results.map((r) => [r.rel, r.dir]), [["", from], ["watch-dry-run", path.join(from, "watch-dry-run")]]);
    assert.deepEqual(seen.map((o) => o.legacyPidFile), [path.join(from, "watch.pid.json"), path.join(from, "watch-dry-run", "watch.pid.json")]);
    mkdirSync(path.join(from, "watch-dry-run"), { recursive: true });
    const beat = new Date().toISOString();
    writeFileSync(path.join(from, "watch-dry-run", "watch.pid.json"), JSON.stringify({ pid: process.pid, heartbeatAt: beat, binPath: "C:/elsewhere/bin/t3bot.mjs" }));
    assert.deepEqual(legacyWatchersRunning({ from, to }), [{ dir: path.join(from, "watch-dry-run"), pid: process.pid, binPath: "C:/elsewhere/bin/t3bot.mjs" }]);
  });

  it("a real old watcher stops sending, exits, and the copy is what it left", async () => {
    // Behaves like the watcher before the rename: heartbeats into its pid file, exits once that is gone.
    const h = legacyHome(null, { pid: false });
    const pidFile = path.join(h.from, "watch.pid.json");
    const script = `
      const fs = require("node:fs");
      const pidFile = ${JSON.stringify(pidFile)};
      const beat = () => fs.writeFileSync(pidFile, JSON.stringify({ pid: process.pid, heartbeatAt: new Date().toISOString(), lastPollAt: new Date().toISOString(), binPath: "C:/elsewhere/bin/t3bot.mjs" }));
      beat();
      setInterval(() => {
        if (!fs.existsSync(pidFile)) {
          fs.writeFileSync(${JSON.stringify(path.join(h.from, "notify-state.json"))}, '{"final":true}\\n');
          process.exit(0);
        }
        beat();
      }, 100);
    `;
    const child = spawn(process.execPath, ["-e", script], { stdio: "ignore" });
    const exited = new Promise((r) => child.on("exit", r));
    while (!existsSync(pidFile)) await new Promise((r) => setTimeout(r, 20));
    const result = migrateLegacyData({ from: h.from, to: h.to, now: () => NOW, secureSecretFile: () => true, exitWaitMs: 10_000 });
    assert.deepEqual(result.stopped, [""]);
    await exited;
    assert.equal(readFileSync(path.join(h.to, "notify-state.json"), "utf8"), '{"final":true}\n');
    assert.equal(JSON.parse(readFileSync(path.join(h.to, "watch.last.json"), "utf8")).pid, child.pid);
  });

  it("a relative GROKBOT_DISPATCHER_HOME is taken from the home folder; a relative watch dir (as before) from the caller's, passed on resolved", () => {
    const keys = ["GROKBOT_DISPATCHER_HOME", "GROKBOT_DISPATCHER_WATCH_DIR"];
    const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    process.env.GROKBOT_DISPATCHER_HOME = "botdata";
    process.env.GROKBOT_DISPATCHER_WATCH_DIR = "botwatch";
    try {
      assert.equal(dataDir(), path.join(homedir(), "botdata"));
      assert.equal(watchDir(), path.resolve("botwatch"));
      let opts = null;
      spawnWatcherDetached({ spawn: (_exe, _args, o) => ((opts = o), { pid: 1, unref() {} }) });
      assert.equal(opts.env.GROKBOT_DISPATCHER_WATCH_DIR, path.resolve("botwatch"));
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("an empty data dir that is a link: the data goes where it points, and the link stays", () => {
    const h = legacyHome();
    const target = path.join(h.home, "elsewhere");
    mkdirSync(target);
    symlinkSync(target, h.to, "junction");
    assert.equal(run(h).result.migrated, true);
    assert.equal(readFileSync(path.join(target, "grok.token"), "utf8"), h.files["grok.token"]);
    assert.equal(readFileSync(path.join(h.to, "grok.token"), "utf8"), h.files["grok.token"]);
  });

  it("the CLI stops it (and the dry-run one) on any command (also `watch --run`), unless an isolated watch dir is set", () => {
    const src = readFileSync(path.join(ROOT, "bin", "grokbot-dispatcher.mjs"), "utf8");
    const retireAt = src.indexOf('if (!envValue("WATCH_DIR")) stoppedOld = retireLegacyWatchers().some((r) => r.retired && r.rel === "") || stoppedOld;');
    assert.ok(retireAt > 0 && retireAt < src.indexOf("switch (cmd)"), "called in main before any command runs");
    // A stopped one is replaced at once, also for commands that don't start the watcher themselves.
    // Only for the real watcher: an old dry-run one is not replaced by one that POSTs real wakes.
    assert.ok(src.includes("stoppedOld = moved.startWatcher ?? false;"));
    // `watch` (not --dry-run) starts, runs or stops the real one itself; its --status leaves it to main.
    assert.ok(src.includes('const realWatch = cmd === "watch" && !flags["dry-run"];'));
    assert.ok(src.includes('const replacesOld = stoppedOld && !envValue("WATCH_DIR") && (!realWatch || (flags.status && !flags.run && !flags.stop));'));
    assert.ok(src.includes("if (WATCHER_COMMANDS.has(cmd) || replacesOld) ensureWatcherRunning();"));
  });
});

describe("migration environment", () => {
  it("restricts a secret to the user by domain account first, then bare, also without USERNAME", { skip: process.platform !== "win32" }, () => {
    const tried = (env, okFor) => {
      const accounts = [];
      const ok = secureSecretFile("C:/x/grok.token", {
        env,
        spawnSync: (_cmd, a) => {
          accounts.push(a.at(-1));
          return { status: okFor(a.at(-1)) ? 0 : 1332 };
        },
      });
      return { ok, accounts };
    };
    assert.deepEqual(tried({ USERNAME: "jdoe", USERDOMAIN: "AzureAD" }, () => true), { ok: true, accounts: ["AzureAD\\jdoe:F"] });
    assert.deepEqual(tried({ USERNAME: "jdoe", USERDOMAIN: "PC" }, (a) => a === "jdoe:F"), { ok: true, accounts: ["PC\\jdoe:F", "jdoe:F"] });
    assert.deepEqual(tried({ USERNAME: "jdoe" }, () => false), { ok: false, accounts: ["jdoe:F"] });
    assert.deepEqual(tried({}, () => true).accounts, [`${userInfo().username}:F`]);
  });

  it("the CLI tests run without the developer's own GROKBOT_DISPATCHER_* / T3BOT_* settings", () => {
    const keys = ["GROKBOT_DISPATCHER_HOME", "T3BOT_WATCH_DIR", "T3BOT_BACKEND"];
    const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    for (const k of keys) process.env[k] = "C:/real";
    try {
      const env = cliEnv("C:/home");
      assert.deepEqual(keys.filter((k) => k in env), []);
      assert.equal(env.USERPROFILE, "C:/home");
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
