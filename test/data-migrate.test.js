import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MOVED_NOTE, legacyStateFiles, migrateLegacyData } from "../lib/data-migrate.js";
import { dataDir } from "../lib/paths.js";
import { LEGACY_STOP_MARK_PREFIX, legacyStopMarkPath, legacyWatchersRunning, recordLastWatcher, retireLegacyWatcher, retireLegacyWatchers, spawnWatcherDetached } from "../lib/watcher.js";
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
      assert.equal(r.recordLast, false);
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
      () => run(h, { secureSecretFile: () => { throw new Error("icacls crashed"); } }),
      (e) => /Could not copy this tool's data/.test(e.message) && e.message.includes("icacls crashed") && e.message.includes(h.from),
    );
    assert.equal(existsSync(h.to), false);
    assert.deepEqual(stagingLeft(h), []);
    assert.deepEqual(snapshot(h.from), before);
    assert.equal(run(h).result.migrated, true);
  });

  it("a secret that can't be restricted to the user fails the migration rather than being published", () => {
    const h = legacyHome();
    assert.throws(() => run(h, { secureSecretFile: () => false }), /could not restrict .*grok\.token to the current user/);
    assert.equal(existsSync(h.to), false);
    assert.deepEqual(stagingLeft(h), []);
  });

  it("stops the old watcher only after a full copy worked, then copies the files as it left them", () => {
    // A failing copy: no watcher was asked to stop, so it keeps running.
    const failing = legacyHome();
    const asked = [];
    assert.throws(() => run(failing, { secureSecretFile: () => false, onStop: (o) => asked.push(o) }));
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
    assert.deepEqual(result, { migrated: false, reason: "exists", stopped: [] });
    assert.deepEqual(snapshot(h.to), { "winner.json": "{}" });
    assert.deepEqual(stagingLeft(h), []);
  });

  it("fails, putting nothing in place, when the old watcher may not be stopped, or another command is stopping it", () => {
    for (const [stopResult, re] of [
      [{ retired: false, reason: "would-stop", pid: 4242 }, /must stop first; run a command without GROKBOT_DISPATCHER_WATCH_DIR once/],
      [{ retired: false, reason: "stopping", pid: 4242 }, /\(pid 4242\) is still stopping; run the command again/],
    ]) {
      const h = legacyHome();
      const before = snapshot(h.from);
      assert.throws(() => run(h, { stopResult }), re);
      assert.equal(existsSync(h.to), false);
      assert.deepEqual(stagingLeft(h), []);
      assert.deepEqual(snapshot(h.from), before);
    }
  });

  it("goes on when an old watcher can't be stopped: it keeps running on the old files, like another checkout's", () => {
    for (const stopResult of [
      { retired: false, reason: "could-not-stop", pid: 4242, error: "EPERM" },
      { retired: false, reason: "error: EACCES" },
    ]) {
      const h = legacyHome();
      const { result } = run(h, { stopResult });
      assert.equal(result.migrated, true);
      assert.deepEqual(result.stopped, []);
    }
  });

  it("once one watcher is stopped here, another one still stopping elsewhere doesn't hold it up", () => {
    const h = legacyHome();
    const retire = (o) => (o.legacyPidFile.includes("watch-dry-run") ? { retired: false, reason: "stopping", pid: 77 } : { retired: true, pid: 4242 });
    const { result } = run(h, { retireLegacyWatcher: retire });
    assert.equal(result.migrated, true);
    assert.deepEqual(result.stopped, [""]);
  });

  it("copies again when another command already stopped the watcher (its copy may be from before)", () => {
    const h = legacyHome();
    const onStop = (o) => {
      if (!o.legacyPidFile.includes("watch-dry-run")) writeFileSync(path.join(h.from, "notify-state.json"), '{"final":true}\n');
    };
    const { result } = run(h, { onStop, stopResult: { retired: false, reason: "already-retired", pid: 4242 } });
    assert.deepEqual(result.stopped, []);
    assert.equal(readFileSync(path.join(h.to, "notify-state.json"), "utf8"), '{"final":true}\n');
  });

  it("keeps the first copy when the copy after the stop fails: complete, only without the last writes", () => {
    const h = legacyHome();
    let secured = 0;
    const onStop = (o) => {
      if (!o.legacyPidFile.includes("watch-dry-run")) writeFileSync(path.join(h.from, "notify-state.json"), '{"final":true}\n');
    };
    const { result } = run(h, { onStop, stopResult: { retired: true, pid: 4242 }, secureSecretFile: () => ++secured <= 2 });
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
    assert.equal(run(h, { defaultTo: h.to }).result.migrated, true);
    const other = path.join(h.home, "other-instance");
    assert.deepEqual(run({ ...h, to: other }, { defaultTo: h.to }).result, { migrated: false, reason: "moved-before" });
    assert.equal(existsSync(other), false);
    rmSync(h.to, { recursive: true });
    assert.deepEqual(run(h, { defaultTo: h.to }).result, { migrated: false, reason: "moved-before" }, "a reset of the default one too");
    // Copying again on purpose: without the note it does.
    rmSync(path.join(h.from, MOVED_NOTE));
    assert.equal(run({ ...h, to: other }, { defaultTo: h.to }).result.migrated, true);
  });

  it("a first copy to a one-off GROKBOT_DISPATCHER_HOME still leaves one for the default data dir", () => {
    const h = legacyHome();
    const oneOff = path.join(h.home, "try");
    assert.equal(run({ ...h, to: oneOff }, { defaultTo: h.to }).result.migrated, true);
    assert.equal(run(h, { defaultTo: h.to }).result.migrated, true);
    assert.equal(readFileSync(path.join(h.to, "grok.token"), "utf8"), h.files["grok.token"]);
    const note = readFileSync(path.join(h.from, MOVED_NOTE), "utf8");
    assert.ok(note.includes(`Copied to: ${oneOff}`) && note.includes(`Copied to: ${h.to}`), note);
  });

  it("does nothing when the data dir is pointed at the old folder", () => {
    const h = legacyHome();
    assert.deepEqual(run(h, { to: h.from }).result, { migrated: false, reason: "same-dir" });
    assert.equal(existsSync(path.join(h.from, MOVED_NOTE)), false);
  });

  it("lists only state files: no locks, temp files, pid files, stop marks, note or other folders", () => {
    const h = legacyHome();
    addNoise(h.from);
    writeFileSync(path.join(h.from, `${LEGACY_STOP_MARK_PREFIX}0123456789abcdef.json`), "");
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
      assert.deepEqual(out.bots.map((b) => b.bot), ["grok"]);
      assert.equal(readFileSync(path.join(h.to, "grok.threads.json"), "utf8"), h.files["grok.threads.json"]);
      assert.ok(existsSync(path.join(h.from, MOVED_NOTE)));
      assert.equal(r.stderr, "", "nothing on stderr (PowerShell callers may treat it as an error)");
    }
  });
});

describe("a watcher still running from ~/.t3/bots", () => {
  const bin = path.resolve("C:/x/grokbot-dispatcher/bin/grokbot-dispatcher.mjs");
  const NOW_MS = Date.parse("2026-10-27T10:00:00.000Z");
  const OURS = "C:/x/grokbot-dispatcher/bin/t3bot.mjs";
  const setup = (info, { survives = false, killError = null } = {}) => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-legacy-watch-"));
    const legacyPidFile = path.join(dir, "watch.pid.json");
    const record = { pid: 4242, startedAt: "2026-10-27T08:00:00.000Z", heartbeatAt: new Date(NOW_MS - 5000).toISOString(), lastPollAt: "2026-10-27T09:59:50.000Z", ...info };
    for (const k of Object.keys(record)) if (record[k] === undefined) delete record[k];
    writeFileSync(legacyPidFile, JSON.stringify(record));
    const killed = [];
    const alive = new Set([4242]);
    const s = { killed, alive, legacyPidFile, mark: legacyStopMarkPath(legacyPidFile, record) };
    s.deps = {
      legacyPidFile,
      lastFile: path.join(dir, "new", "watch.last.json"),
      binPath: bin,
      nowMs: NOW_MS,
      exitWaitMs: 100,
      kill: (pid, sig) => {
        if (sig === 0) {
          if (!alive.has(pid)) throw Object.assign(new Error("gone"), { code: "ESRCH" });
          return;
        }
        // The mark is the claim: written before the kill, so a lost kill can't lead to a second one on a reused pid.
        assert.ok(existsSync(s.mark), "stop mark written before the kill");
        killed.push(pid);
        if (killError) throw Object.assign(new Error(killError), { code: killError });
        if (!survives) alive.delete(pid);
      },
    };
    s.before = readFileSync(legacyPidFile, "utf8");
    return s;
  };

  it("is stopped when this checkout started it (legacy t3bot entry), and the new watcher catches up from it", () => {
    const s = setup({ binPath: OURS });
    assert.deepEqual(retireLegacyWatcher(s.deps), { retired: true, pid: 4242 });
    assert.deepEqual(s.killed, [4242]);
    assert.equal(JSON.parse(readFileSync(s.deps.lastFile, "utf8")).lastPollAt, "2026-10-27T09:59:50.000Z");
    assert.equal(readFileSync(s.legacyPidFile, "utf8"), s.before, "the old pid file is left as it was");
    assert.ok(existsSync(s.mark), "its stop mark stays next to the old pid file");
  });

  it("is stopped only once: a reused pid with the old, still fresh pid file is not killed again (with or without a start time)", () => {
    for (const startedAt of ["2026-10-27T08:00:00.000Z", undefined]) {
      const s = setup({ binPath: OURS, startedAt });
      retireLegacyWatcher(s.deps);
      s.alive.add(4242); // Windows gave the pid to another process within the heartbeat window.
      assert.deepEqual(retireLegacyWatcher(s.deps), { retired: false, reason: "already-retired", pid: 4242 });
      assert.deepEqual(s.killed, [4242]);
    }
  });

  it("only the process that creates the stop mark kills: another one claimed it and is stopping it", () => {
    const s = setup({ binPath: OURS });
    writeFileSync(s.mark, "");
    // Still alive after the wait: not reported as gone (the migration must not copy yet).
    assert.deepEqual(retireLegacyWatcher(s.deps), { retired: false, reason: "stopping", pid: 4242 });
    // It exits while this one waits.
    let probes = 0;
    const exiting = {
      ...s.deps,
      kill: (pid, sig) => {
        if (sig === 0 && ++probes > 1) s.alive.delete(pid);
        return s.deps.kill(pid, sig);
      },
    };
    assert.deepEqual(retireLegacyWatcher(exiting), { retired: false, reason: "already-retired", pid: 4242 });
    assert.deepEqual(s.killed, []);
  });

  it("follows a claim whose process died before recording how the stop went with a new attempt", () => {
    const s = setup({ binPath: OURS });
    writeFileSync(s.mark, "");
    const old = new Date(Date.now() - 60_000);
    utimesSync(s.mark, old, old);
    assert.deepEqual(retireLegacyWatcher(s.deps), { retired: true, pid: 4242 });
    assert.deepEqual(s.killed, [4242]);
    assert.equal(existsSync(s.mark), false, "the dead claim is removed once the new attempt recorded its outcome");
    assert.ok(JSON.parse(readFileSync(legacyStopMarkPath(s.legacyPidFile, { pid: 4242, startedAt: "2026-10-27T08:00:00.000Z" }, 1), "utf8")).stoppedAt);
  });

  it("leaves a watcher alone whose pid file doesn't name its checkout (from before that was recorded)", () => {
    const s = setup({});
    assert.equal(retireLegacyWatcher(s.deps).reason, "other-checkout");
    assert.deepEqual(s.killed, []);
  });

  it("two commands retrying at once: only the one that creates the next mark kills", () => {
    const s = setup({ binPath: OURS });
    const old = new Date(Date.now() - 60_000);
    writeFileSync(s.mark, JSON.stringify({ failedAt: old.toISOString() }));
    utimesSync(s.mark, old, old);
    // The other command has just claimed the next attempt (and is stopping it).
    writeFileSync(legacyStopMarkPath(s.legacyPidFile, { pid: 4242, startedAt: "2026-10-27T08:00:00.000Z" }, 1), "");
    assert.equal(retireLegacyWatcher({ ...s.deps, retryAfterMs: 0 }).reason, "stopping");
    assert.deepEqual(s.killed, []);
  });

  it("retires both old watchers, naming each one's folder, and lists the ones still running", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-legacy-both-"));
    const from = path.join(dir, "old");
    const to = path.join(dir, "new");
    const seen = [];
    const results = retireLegacyWatchers({ from, to, retireOne: (o) => (seen.push(o), { retired: false, reason: "not-running" }) });
    assert.deepEqual(results.map((r) => r.dir), [from, path.join(from, "watch-dry-run")]);
    assert.deepEqual(seen.map((o) => [o.legacyPidFile, o.lastFile]), [
      [path.join(from, "watch.pid.json"), path.join(to, "watch.last.json")],
      [path.join(from, "watch-dry-run", "watch.pid.json"), path.join(to, "watch-dry-run", "watch.last.json")],
    ]);
    mkdirSync(path.join(from, "watch-dry-run"), { recursive: true });
    const beat = new Date().toISOString();
    writeFileSync(path.join(from, "watch-dry-run", "watch.pid.json"), JSON.stringify({ pid: process.pid, heartbeatAt: beat, binPath: "C:/elsewhere/bin/t3bot.mjs" }));
    assert.deepEqual(legacyWatchersRunning({ from, to }), [{ dir: path.join(from, "watch-dry-run"), pid: process.pid, binPath: "C:/elsewhere/bin/t3bot.mjs", sameCheckout: false }]);
  });

  it("a started watcher gets a relative GROKBOT_DISPATCHER_HOME resolved, so it uses the caller's data dir", () => {
    const prev = process.env.GROKBOT_DISPATCHER_HOME;
    process.env.GROKBOT_DISPATCHER_HOME = "botdata";
    try {
      let opts = null;
      spawnWatcherDetached({ spawn: (_exe, _args, o) => ((opts = o), { pid: 1, unref() {} }) });
      assert.equal(opts.env.GROKBOT_DISPATCHER_HOME, path.resolve("botdata"));
      assert.notEqual(path.resolve(opts.cwd, "botdata"), path.resolve("botdata"), "the watcher runs elsewhere");
    } finally {
      if (prev === undefined) delete process.env.GROKBOT_DISPATCHER_HOME;
      else process.env.GROKBOT_DISPATCHER_HOME = prev;
    }
  });

  it("reports a watcher it could not stop, and leaves it alone for a while instead of waiting on every command", () => {
    const denied = setup({ binPath: OURS }, { survives: true, killError: "EPERM" });
    const t0 = Date.now();
    assert.deepEqual(retireLegacyWatcher({ ...denied.deps, exitWaitMs: 5000 }), { retired: false, reason: "could-not-stop", pid: 4242, error: "EPERM" });
    assert.ok(Date.now() - t0 < 2000, "a refused kill is not waited on");
    assert.deepEqual(retireLegacyWatcher(denied.deps), { retired: false, reason: "could-not-stop", pid: 4242, error: "EPERM" }, "reported again");
    assert.deepEqual(denied.killed, [4242], "without another try");
    // Once the hold-off is over, a later command tries again, under a new mark: a claim is never replaced.
    assert.equal(retireLegacyWatcher({ ...denied.deps, retryAfterMs: 0 }).reason, "could-not-stop");
    assert.deepEqual(denied.killed, [4242, 4242]);
    // Only the latest mark stays: the marks don't pile up while it keeps failing.
    const marks = () => readdirSync(path.dirname(denied.legacyPidFile)).filter((n) => n.startsWith(LEGACY_STOP_MARK_PREFIX));
    assert.deepEqual(marks(), [path.basename(legacyStopMarkPath(denied.legacyPidFile, { pid: 4242, startedAt: "2026-10-27T08:00:00.000Z" }, 1))]);
    retireLegacyWatcher({ ...denied.deps, retryAfterMs: 0 });
    assert.equal(marks().length, 1);
    const survivor = setup({ binPath: OURS }, { survives: true });
    assert.equal(retireLegacyWatcher(survivor.deps).reason, "could-not-stop");
    assert.equal(retireLegacyWatcher(survivor.deps).reason, "could-not-stop");
    assert.deepEqual(survivor.killed, [4242]);
    assert.equal(existsSync(survivor.deps.lastFile), false);
  });

  it("does not set the new watcher's catch-up back: a newer watch.last.json stays", () => {
    const s = setup({ binPath: OURS });
    mkdirSync(path.dirname(s.deps.lastFile), { recursive: true });
    writeFileSync(s.deps.lastFile, JSON.stringify({ pid: 9000, lastPollAt: "2026-10-27T09:59:59.000Z" }));
    assert.equal(retireLegacyWatcher(s.deps).retired, true);
    assert.equal(JSON.parse(readFileSync(s.deps.lastFile, "utf8")).pid, 9000);
    // Without keepNewer (a watcher stopped by its own checkout) it is written as before.
    recordLastWatcher({ pid: 1, lastPollAt: "2026-01-01T00:00:00.000Z" }, { lastFile: s.deps.lastFile });
    assert.equal(JSON.parse(readFileSync(s.deps.lastFile, "utf8")).pid, 1);
  });

  it("with mayStop false only says it would stop it", () => {
    const s = setup({ binPath: OURS });
    assert.deepEqual(retireLegacyWatcher({ ...s.deps, mayStop: false }), { retired: false, reason: "would-stop", pid: 4242 });
    assert.deepEqual(s.killed, []);
    assert.equal(existsSync(s.mark), false);
  });

  it("is left alone when another checkout started it, or when it is not running", () => {
    const other = setup({ binPath: "C:/elsewhere/bin/t3bot.mjs" });
    assert.equal(retireLegacyWatcher(other.deps).reason, "other-checkout");
    const stale = setup({ binPath: OURS, heartbeatAt: new Date(NOW_MS - 10 * 60_000).toISOString() });
    assert.equal(retireLegacyWatcher(stale.deps).reason, "not-running");
    assert.deepEqual([...other.killed, ...stale.killed], []);
  });

  it("the CLI stops it (and the dry-run one) on any command (also `watch --run`), unless an isolated watch dir is set", () => {
    const src = readFileSync(path.join(ROOT, "bin", "grokbot-dispatcher.mjs"), "utf8");
    const retireAt = src.indexOf('if (!envValue("WATCH_DIR")) stoppedOld = retireLegacyWatchers().some((r) => r.retired && r.rel === "") || stoppedOld;');
    assert.ok(retireAt > 0 && retireAt < src.indexOf("switch (cmd)"), "called in main before any command runs");
    // A stopped one is replaced at once, also for commands that don't start the watcher themselves.
    // Only for the real watcher: an old dry-run one is not replaced by one that POSTs real wakes.
    assert.ok(src.includes('stoppedOld = migrateLegacyData().stopped?.includes("") ?? false;'));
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
