// `compute run`, `status` and `clean` through the real CLI, each test in a home of its own: a job's output and exit
// code, turns taken by real processes, a benchmark's exclusivity, places kept and given up.
import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildJob } from "../lib/compute/job.js";
import { queueConfig } from "../lib/compute/kinds.js";
import { withTurn } from "../lib/compute/queue.js";
import { runQueued } from "../lib/compute/run.js";
import { cleanCheckout } from "../lib/repo/clean-outputs.js";
import { runProcess } from "../lib/repo/run.js";
import { readComputeQueue, updateComputeQueue } from "../lib/state/compute-store.js";
import { BIN, cliEnv, runCli } from "./cli-env.js";
import { guardChildProcesses } from "./helpers/child-guard.js";
import { alive, exited } from "./helpers/process.js";
import { tempHome } from "./helpers/temp.js";
import { gitIn, makeRepos } from "./repo-helpers.js";

guardChildProcesses();

/** A home whose queue looks only at its own jobs: this machine may be busy, or its owner at it, while the tests run. */
function queueHome(compute = {}) {
  const home = tempHome("gd-compute-");
  writeFileSync(path.join(home, ".grokbot-dispatcher", "settings.json"), JSON.stringify({ compute: { watchMachine: false, ...compute } }));
  return home;
}
const computeFile = (home) => path.join(home, ".grokbot-dispatcher", "compute-queue.json");
const queueOf = (home) => readComputeQueue({ computeFile: computeFile(home) });

/** A command that appends when it starts and when it ends to `log`, and takes `ms` in between. */
const noted = (log, name, ms = 0) => [process.execPath, "-e", `const f=require('fs');const t=(w)=>f.appendFileSync(${JSON.stringify(log)},w+' ${name}\\n');t('start');setTimeout(()=>t('end'),${ms})`];
const notes = (log) => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);

const compute = (home, args, opts) => runCli(["compute", ...args], { home, ...opts });

// Below-normal priority workers may take most of the CLI timeout to start during a full Windows run.
// Stop waiting on exit, and bound even the jobs launched directly without runCli's timeout.
async function firstRunning(command, log, ready = () => true) {
  let finished = false;
  const done = () => { finished = true; };
  command.then(done, done);
  const deadline = Date.now() + 30_000;
  while (!finished && Date.now() < deadline) {
    if (notes(log).length === 1 && ready()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(finished ? "job exited before it was ready" : "job did not start within 30 seconds");
}

async function killRunning(child, log, ready) {
  const stopped = exited(child);
  try {
    await firstRunning(stopped, log, ready);
  } finally {
    child.kill("SIGTERM");
    await stopped;
  }
}

async function until(what, check) {
  for (let i = 0; i < 400; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail(`never happened: ${what}`);
}

describe("compute run", () => {
  it("runs the command with its own arguments, its output on stderr and its exit code as this command's", async () => {
    const home = queueHome();
    const script = "console.log('out', ...process.argv.slice(1)); console.error('err'); process.exit(7)";
    // Its flags are its own, with `--` before it or (as PowerShell leaves it) without.
    for (const dashes of [["--"], []]) {
      const r = await compute(home, ["run", "--kind", "tests", ...dashes, process.execPath, "-e", script, "--", "--kind", "x y"]);
      assert.equal(r.code, 7);
      assert.deepEqual([r.json.ok, r.json.code, r.json.exitCode, r.json.kind], [false, "compute-command-failed", 7, "tests"]);
      assert.match(r.stderr, /^out --kind x y$/m);
      assert.match(r.stderr, /^err$/m);
    }
    const fine = await compute(home, ["run", "--", process.execPath, "-e", "0"]);
    assert.deepEqual([fine.code, fine.json.ok, fine.json.exitCode], [0, true, 0]);
    assert.deepEqual(Object.keys(queueOf(home).jobs), []);
  });

  it("fails with a code when the command can't be started, the kind is unknown or the disk is too full", async () => {
    const home = queueHome();
    const code = async (...args) => (await compute(home, ["run", ...args])).json.code;
    assert.equal(await code("--", "no-such-program-here"), "compute-not-started");
    assert.equal(await code("--kind", "teleport", "--", "true"), "compute-unknown-kind");
    assert.equal(await code("--disk", "99999", "--", "true"), "compute-disk-low");
    assert.deepEqual(Object.keys(queueOf(home).jobs), []);
  });

  it("lets a short job through beside a long one, and makes the next long one wait its turn", async () => {
    const home = queueHome();
    const log = path.join(home, "log");
    const long = compute(home, ["run", "--kind", "build", "--minutes", "30", "--label", "first", "--", ...noted(log, "first", 2500)]);
    await firstRunning(long, log);
    const second = compute(home, ["run", "--kind", "build", "--minutes", "20", "--label", "second", "--", ...noted(log, "second")]);
    await until("the second waits", () => Object.values(queueOf(home).jobs).some((j) => j.label === "second"));
    const short = await compute(home, ["run", "--kind", "tests", "--minutes", "1", "--", ...noted(log, "short")]);
    assert.equal(short.json.waitedSeconds, 0);
    const status = (await compute(home, ["status"])).json;
    assert.deepEqual([status.running.map((j) => j.label), status.waiting.map((j) => j.label)], [["first"], ["second"]]);
    assert.match(status.waiting[0].waitingFor[0], /not enough CPU beside "first"/);
    const r = await second;
    await long;
    assert.match(r.stderr, /compute queue: waiting, 1 of 1: not enough CPU beside "first"/);
    assert.deepEqual(notes(log), ["start first", "start short", "end short", "end first", "start second", "end second"]);
  });

  it("gives a benchmark the machine to itself: nothing starts beside it, not even a short job", async () => {
    const home = queueHome();
    const log = path.join(home, "log");
    const before = compute(home, ["run", "--kind", "tests", "--minutes", "1", "--", ...noted(log, "before", 1200)]);
    await firstRunning(before, log);
    const bench = compute(home, ["run", "--kind", "benchmark", "--minutes", "1", "--", ...noted(log, "bench", 1500)]);
    await until("the benchmark runs", () => notes(log).includes("start bench"));
    const after = ["a", "b"].map((name) => compute(home, ["run", "--kind", "tests", "--minutes", "0.1", "--", ...noted(log, name)]));
    for (const r of await Promise.all([before, bench, ...after])) assert.equal(r.code, 0, r.stderr);
    const all = notes(log);
    assert.deepEqual(all.slice(0, 4), ["start before", "end before", "start bench", "end bench"]);
    assert.equal(all.length, 8);
  });

  it("runs what a job starts with compute run inside that job's turn", async () => {
    const home = queueHome();
    const inner = [BIN, "compute", "run", "--kind", "benchmark", "--", process.execPath, "-e", "console.log('inner ran')"];
    const r = await compute(home, ["run", "--kind", "benchmark", "--", process.execPath, ...inner]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stderr, /^inner ran$/m);
    assert.match(r.stderr, /"nested":true/);
  });

  it("gives up after --max-wait, and the same command gets its place back", async () => {
    const home = queueHome();
    const log = path.join(home, "log");
    const long = compute(home, ["run", "--kind", "unity", "--minutes", "30", "--disk", "0", "--label", "import", "--", ...noted(log, "import", 2500)]);
    await firstRunning(long, log);
    const again = ["run", "--kind", "unity", "--minutes", "10", "--disk", "0", "--", ...noted(log, "tests")];
    const gaveUp = await compute(home, [...again.slice(0, 1), "--max-wait", "0", ...again.slice(1)]);
    assert.deepEqual([gaveUp.code, gaveUp.json.code], [1, "compute-wait-timeout"]);
    assert.match(gaveUp.json.waitingFor[0], /the Unity editor is taken by "import"/);
    const [left] = Object.values(queueOf(home).jobs).filter((j) => j.state === "left");
    const second = compute(home, again);
    await until("it waits again", () => Object.values(queueOf(home).jobs).some((j) => j.state === "waiting"));
    assert.equal(Object.values(queueOf(home).jobs).find((j) => j.state === "waiting").joinedAtMs, left.joinedAtMs);
    await long;
    assert.equal((await second).code, 0);
  });

  it("gives up the turn of a job whose process was killed, and its command with it", async () => {
    const home = queueHome();
    const log = path.join(home, "log");
    const child = spawn(process.execPath, [BIN, "compute", "run", "--kind", "benchmark", "--", ...noted(log, "killed", 20_000)], { env: cliEnv(home), stdio: "ignore" });
    await killRunning(child, log, () => Object.values(queueOf(home).jobs)[0]?.childPids);
    const next = await compute(home, ["run", "--kind", "tests", "--", ...noted(log, "next")]);
    assert.equal(next.code, 0);
    assert.deepEqual(notes(log), ["start killed", "start next", "end next"]);
  });

  for (const enabled of [true, false]) it(`stops what a killed job's command started too, not only the command${enabled ? "" : ", with the queue turned off"}`, async () => {
    const home = queueHome({ enabled });
    const log = path.join(home, "log");
    const started = path.join(home, "pid");
    // A build script: the program it starts is the one that matters.
    const script = `const c=require('child_process').spawn(process.execPath,${JSON.stringify(noted(log, "editor", 20_000).slice(1))});require('fs').writeFileSync(${JSON.stringify(started)},String(c.pid));setTimeout(()=>{},20_000)`;
    const child = spawn(process.execPath, [BIN, "compute", "run", "--kind", "unity", "--disk", "0", "--", process.execPath, "-e", script], { env: cliEnv(home), stdio: "ignore" });
    await killRunning(child, log, () => existsSync(started) && (!enabled || Object.values(queueOf(home).jobs)[0]?.childPids));
    await until("the editor is gone", () => !alive(Number(readFileSync(started, "utf8"))));
  });

  it("runs the command below normal priority and leaves its own process as it was", async () => {
    const home = queueHome();
    const out = path.join(home, "priority");
    const before = os.getPriority();
    const settings = { watchMachine: false };
    const run = (kind) => runQueued({ argv: [process.execPath, "-e", `setTimeout(()=>require('fs').writeFileSync(${JSON.stringify(out)},String(require('os').getPriority())),100)`], cwd: home, kind }, { settings, stdio: "ignore" }, { computeFile: computeFile(home), env: {} });
    await run("tests");
    assert.equal(Number(readFileSync(out, "utf8")), os.constants.priority.PRIORITY_BELOW_NORMAL);
    await run("benchmark");
    assert.deepEqual([Number(readFileSync(out, "utf8")), os.getPriority()], [before, before]);
  });

  it("remembers how long a command took, for the next time it is asked for", async () => {
    const home = queueHome();
    const command = ["--kind", "tests", "--", process.execPath, "-e", "0"];
    const expected = async () => (await compute(home, ["run", "--dry-run", ...command])).json.job;
    assert.deepEqual([(await expected()).measured, (await expected()).expectedMinutes], [false, 10]);
    await compute(home, ["run", ...command]);
    const after = await expected();
    assert.equal(after.measured, true);
    assert.ok(after.expectedMinutes < 1);
  });

  it("works on with a damaged queue file", async () => {
    const home = queueHome();
    writeFileSync(computeFile(home), "{ half");
    assert.equal((await compute(home, ["run", "--", process.execPath, "-e", "0"])).code, 0);
  });

  it("starts everything at once when the device turned the queue off", async () => {
    const home = queueHome({ enabled: false });
    updateComputeQueue((q) => (q.jobs.job_x = { id: "job_x", state: "running", kind: "benchmark", label: "x", exclusive: true, locks: [], cpu: 100, gpu: 0, ramGb: 1, pid: process.pid, cwd: home, estimateMs: 1e6, joinedAtMs: Date.now(), startedAtMs: Date.now(), heartbeatMs: Date.now() }), { computeFile: computeFile(home) });
    assert.equal((await compute(home, ["run", "--max-wait", "0", "--", process.execPath, "-e", "0"])).code, 0);
  });
});

describe("a place in the queue, on a made-up clock", () => {
  /** A job of `kind` taken through the queue in this process; `tick(seconds)` runs at every look it takes. */
  function turn(kind, { machine = {}, tick = () => {}, ...more } = {}) {
    let now = Date.now();
    const from = now;
    const file = computeFile(tempHome("gd-compute-"));
    const deps = {
      computeFile: file,
      env: {},
      now: () => now,
      sleep: async (ms) => {
        now += ms;
        tick((now - from) / 1000, file);
      },
      readMachine: async () => ({ atMs: now, cpuPercent: 5, ramTotalGb: 64, ramFreeGb: 50, ownerIdleMs: 3_600_000, outside: {}, ...machine }),
      ...more,
    };
    const job = buildJob({ argv: ["work"], cwd: path.dirname(file), kind }, {}, deps);
    return { file, done: withTurn(job, async () => ({ ok: true }), { config: queueConfig() }, deps) };
  }

  it("is given to a job on a computer that never has the memory it asks for, after a while", async () => {
    const r = await turn("tests", { machine: { ramTotalGb: 16, ramFreeGb: 3 } }).done;
    assert.ok(r.waitedMs >= 10 * 60_000 && r.waitedMs < 11 * 60_000, String(r.waitedMs));
  });

  it("is still its own after another process took it for gone", async () => {
    const suspended = (seconds, file) => seconds === 5 && updateComputeQueue((q) => Object.values(q.jobs).forEach((j) => Object.assign(j, { state: "left", leftAtMs: Date.now() })), { computeFile: file });
    const r = await turn("tests", { machine: { ramTotalGb: 16, ramFreeGb: 3 }, tick: suspended }).done;
    assert.equal(r.result.ok, true);
  });

  it("is given up for good when a job ends: a heartbeat due while its result is put together doesn't bring it back", async () => {
    mock.timers.enable({ apis: ["setInterval"] });
    try {
      let looks = 0;
      const readMachine = async () => {
        // The second look is the one for the benchmark's result.
        if (++looks === 2) mock.timers.tick(60_000);
        return null;
      };
      const r = turn("benchmark", { readMachine });
      await r.done;
      assert.equal(looks, 2);
      assert.deepEqual(readComputeQueue({ computeFile: r.file }).jobs, {});
    } finally {
      mock.timers.reset();
    }
  });
});

describe("a benchmark's machine", () => {
  /** Run a benchmark in this process on a made-up clock, on a machine whose CPU is `cpu(seconds)` and whose owner is idle `idle(seconds)`. */
  async function bench({ cpu = () => 5, idle = () => 3_600 }) {
    let now = Date.now();
    const from = now;
    const seconds = () => (now - from) / 1000;
    const deps = {
      computeFile: computeFile(tempHome("gd-compute-")),
      env: {},
      now: () => now,
      sleep: async (ms) => void (now += ms),
      readMachine: async () => ({ atMs: now, cpuPercent: cpu(seconds()), ramTotalGb: 64, ramFreeGb: 50, ownerIdleMs: idle(seconds()) * 1000, outside: {} }),
      lowerPriority: () => assert.fail("a benchmark runs at normal priority"),
    };
    const job = buildJob({ argv: ["bench"], cwd: deps.computeFile.replace(/[^/\\]+$/, ""), kind: "benchmark" }, {}, deps);
    const work = async () => ((now += 60_000), { ok: true });
    return withTurn(job, work, { config: queueConfig() }, deps);
  }

  it("is waited for until it is quiet, and then nothing is said", async () => {
    const r = await bench({ cpu: (s) => (s < 40 ? 70 : 10) });
    assert.ok(r.waitedMs >= 40_000 && r.waitedMs < 60_000, String(r.waitedMs));
    assert.equal(r.disturbedBy, undefined);
  });

  it("is taken after a while even when it never goes quiet, and the result says so", async () => {
    const r = await bench({ cpu: () => 70 });
    assert.ok(r.waitedMs >= 180_000, String(r.waitedMs));
    assert.deepEqual(r.disturbedBy, ["programs outside the queue were busy when it started"]);
  });

  it("is the owner's first, and the result says when they came back meanwhile", async () => {
    const r = await bench({ idle: (s) => (s < 100 ? 10 : s < 130 ? 400 : 5) });
    assert.ok(r.waitedMs >= 100_000, String(r.waitedMs));
    assert.deepEqual(r.disturbedBy, ["the owner used the machine while it ran"]);
  });
});

describe("compute clean", () => {
  /** A worktree with build output: ignored, except one folder git tracks a file in. */
  function builtWorktree(outputs) {
    const r = makeRepos();
    const write = (rel, text, agoMin) => {
      const file = path.join(r.wt, rel);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, text);
      const at = new Date(Date.now() - agoMin * 60_000);
      utimesSync(file, at, at);
      utimesSync(path.dirname(file), at, at);
    };
    write(".gitignore", "/Builds/\n/Logs/\n", 0);
    write(".grokbot-dispatcher/verify.json", JSON.stringify({ outputs }), 0);
    for (const [i, name] of ["old", "older", "new"].entries()) write(`Builds/${name}/game.bin`, "x".repeat(100), [30, 60, 1][i]);
    write("Builds/tracked/keep.txt", "mine", 90);
    gitIn(r.wt, "add", "-f", "Builds/tracked/keep.txt", ".gitignore");
    return r;
  }

  it("removes what the repository lists, keeping the newest and anything git tracks", async () => {
    const r = builtWorktree([{ path: "Builds/*", keep: 1 }]);
    const dry = await runCli(["compute", "clean", "--repo-path", r.wt, "--dry-run"], { home: r.home });
    assert.deepEqual(dry.json.removed.map((x) => x.path).sort(), ["Builds/old", "Builds/older"]);
    assert.ok(existsSync(path.join(r.wt, "Builds/old")));
    const out = await runCli(["compute", "clean", "--repo-path", r.wt], { home: r.home });
    assert.deepEqual(out.json.kept.map((x) => x.path), ["Builds/tracked"]);
    assert.deepEqual(["new", "old", "older", "tracked"].filter((n) => existsSync(path.join(r.wt, "Builds", n))), ["new", "tracked"]);
  });

  it("keeps the newest output, whatever else is newer in the folder", async () => {
    const r = builtWorktree([{ path: "Builds/*", keep: 1 }]);
    writeFileSync(path.join(r.wt, "Builds/tracked/keep.txt"), "touched after the build");
    writeFileSync(path.join(r.wt, "Builds/.DS_Store"), "x");
    const out = await runCli(["compute", "clean", "--repo-path", r.wt], { home: r.home });
    assert.deepEqual([out.json.removed.map((x) => x.path).sort(), out.json.kept.map((x) => x.path)], [["Builds/old", "Builds/older"], ["Builds/tracked"]]);
  });

  it("keeps an output as long as one of the rules that name it does", async () => {
    const r = builtWorktree([{ path: "Builds/*", keep: 1 }, { path: "Builds/old*", keep: 1 }]);
    const out = await runCli(["compute", "clean", "--repo-path", r.wt], { home: r.home });
    assert.deepEqual(out.json.removed.map((x) => x.path), ["Builds/older"]);
  });

  it("asks git about many files in several calls, each short enough for a command line", async () => {
    const r = builtWorktree([]);
    mkdirSync(path.join(r.wt, "Logs"));
    for (let i = 0; i < 150; i++) writeFileSync(path.join(r.wt, "Logs", `${String(i).padStart(3, "0")}-${"x".repeat(100)}.log`), "x");
    const lengths = [];
    const run = (file, args, opts) => (lengths.push(args.join(" ").length), runProcess(file, args, opts));
    const { removed } = await cleanCheckout(r.wt, [{ path: "Logs/*.log", keep: 1 }], {}, { run, computeFile: computeFile(r.home) });
    assert.equal(removed.length, 149);
    assert.ok(lengths.length > 2 && Math.max(...lengths) < 9_000, String(lengths));
  });

  it("goes by when anything in a folder last changed, not by the folder's own time", async () => {
    const r = builtWorktree([{ path: "Builds/*", keep: 1 }]);
    // Rebuilt into the oldest folder: only the file deep in it is new.
    writeFileSync(path.join(r.wt, "Builds/older/game.bin"), "rebuilt");
    const old = new Date(Date.now() - 60 * 60_000);
    utimesSync(path.join(r.wt, "Builds/older"), old, old);
    const out = await runCli(["compute", "clean", "--repo-path", r.wt], { home: r.home });
    assert.deepEqual(out.json.removed.map((x) => x.path).sort(), ["Builds/new", "Builds/old"]);
  });

  it("never follows a link out of the checkout", async () => {
    const r = builtWorktree([{ path: "Logs/*/*", keep: 1 }]);
    const outside = path.join(r.root, "outside");
    mkdirSync(outside);
    for (const n of ["a", "b"]) writeFileSync(path.join(outside, n), n);
    mkdirSync(path.join(r.wt, "Logs"));
    symlinkSync(outside, path.join(r.wt, "Logs", "link"), "junction");
    const out = await runCli(["compute", "clean", "--repo-path", r.wt], { home: r.home });
    assert.deepEqual(out.json.removed, []);
    assert.ok(["a", "b"].every((n) => existsSync(path.join(outside, n))));
  });

  it("removes nothing in a repository that lists none", async () => {
    const r = makeRepos();
    const out = await runCli(["compute", "clean", "--repo-path", r.wt], { home: r.home });
    assert.deepEqual([out.json.ok, out.json.removed], [true, []]);
  });
});
