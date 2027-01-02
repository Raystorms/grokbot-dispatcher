// The compute queue's smaller parts: what kind a command is, what a job asks for, the machine's readings parsed, a
// Windows batch file's arguments, and which jobs in the file are over. Nothing here waits for a turn.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { cmdArgument, startOf } from "../lib/process-util.js";
import { classifyCommand } from "../lib/compute/classify.js";
import { assertDiskSpace, buildJob, checkoutOf } from "../lib/compute/job.js";
import { countWatched, parseHidIdle, parseMacGpu, parsePs, parseWindowsPresence, readMachine, takeReading } from "../lib/compute/machine.js";
import { prune } from "../lib/compute/queue.js";
import { globRegExp } from "../lib/glob.js";
import { readComputeQueue, updateComputeQueue } from "../lib/state/compute-store.js";
import { tempDir } from "./helpers/temp.js";
import { makeRepos } from "./repo-helpers.js";

describe("compute: which kind a command is", () => {
  const cases = {
    tests: [["npm", "test"], ["npm", "run", "test:unit"], ["npm", "--prefix", "web", "test"], ["npx", "--yes", "vitest", "run"], ["uv", "run", "pytest", "-q"], ["python3", "-m", "pytest"], ["cargo", "test"], ["node", "--test"], ["sh", "-c", "npm ci && npm test"], ["uv", "run", "-m", "pytest"], ["uv", "run", "--with", "pytest-xdist", "pytest"], ["npm", "-w", "web", "test"]],
    install: [["npm", "ci"], ["pnpm", "i"], ["yarn"], ["uv", "sync"], ["git", "lfs", "pull"], ["npx", "playwright", "install"]],
    build: [["cargo", "build", "--release"], ["cmd", "/c", "npm run build"], ["CC=clang", "make"], ["pnpm", "-w", "build"], ["nice", "-n", "10", "cargo", "build"], ["sudo", "-u", "builder", "nohup", "make"], ["xcodebuild", "-scheme", "App"]],
    docker: [["docker", "compose", "up"], ["docker", "build", "."]],
    unity: [["C:\\Program Files\\Unity\\Editor\\Unity.exe", "-batchmode", "-projectPath", "game", "-runTests"], ["powershell", "-Command", "& 'C:\\u\\Unity.exe' -batchmode -projectPath game"], ["./tools/editor", "-batchmode", "-projectPath", "game"]],
    "unity-build": [["/Applications/Unity/Unity.app/Contents/MacOS/Unity", "-batchmode", "-projectPath", "game", "-buildWindows64Player", "out"]],
    render: [["blender", "-b", "scene.blend", "-a"]],
    other: [["ls"], ["python", "tools/build.py"], ["git", "status"], ["docker", "ps"], []],
  };
  for (const [kind, commands] of Object.entries(cases)) {
    it(kind, () => {
      for (const argv of commands) assert.equal(classifyCommand(argv), kind, argv.join(" "));
    });
  }
});

describe("compute: a command as a job", () => {
  const deps = () => ({ computeFile: path.join(tempDir("gd-job-"), "compute-queue.json"), env: {} });

  it("has one key in every worktree of a repository, and another for another command", () => {
    const r = makeRepos();
    const d = deps();
    const key = (cwd, argv) => buildJob({ argv, cwd }, {}, d).key;
    assert.equal(key(r.app, ["npm", "test"]), key(r.wt, ["npm", "test"]));
    assert.notEqual(key(r.app, ["npm", "test"]), key(r.app, ["npm", "ci"]));
    assert.deepEqual([checkoutOf(r.app).linked, checkoutOf(r.wt).linked], [false, true]);
  });

  it("never shows a credential in its label", () => {
    const { label } = buildJob({ argv: ["git", "clone", "https://me:hunter2secret@example.com/x.git", "--token=abc"], cwd: tempDir("gd-job-") }, {}, deps());
    assert.doesNotMatch(label, /hunter2secret|abc/);
  });

  it("knows a Unity project that was never imported", () => {
    const cwd = tempDir("gd-job-", { real: true });
    mkdirSync(path.join(cwd, "ProjectSettings"));
    writeFileSync(path.join(cwd, "ProjectSettings", "ProjectVersion.txt"), "m_EditorVersion: 6000.0\n");
    const argv = ["Unity", "-batchmode", "-projectPath", ".", "-runTests"];
    const cold = buildJob({ argv, cwd }, {}, deps());
    assert.deepEqual([cold.coldProject, cold.estimateMs], [cwd, 45 * 60_000]);
    mkdirSync(path.join(cwd, "Library"));
    writeFileSync(path.join(cwd, "Library", "ArtifactDB"), "");
    const warm = buildJob({ argv, cwd }, {}, deps());
    assert.deepEqual([warm.coldProject, warm.estimateMs], [undefined, 15 * 60_000]);
    assert.notEqual(warm.key, cold.key);
  });

  it("is refused on a disk with less free than it asks for, looking where it writes", () => {
    const cwd = tempDir("gd-job-", { real: true });
    const job = buildJob({ argv: ["x"], cwd, needs: { diskGb: 20 }, output: "Builds/player" }, {}, deps());
    assert.equal(job.diskPath, path.join(cwd, "Builds", "player"));
    const asked = [];
    const statfs = (free) => (dir) => (asked.push(dir), { bavail: free, bsize: 1024 ** 3 });
    assert.throws(() => assertDiskSpace(job, { statfs: statfs(5) }), (e) => e.code === "compute-disk-low" && /5 GB free/.test(e.message));
    assert.doesNotThrow(() => assertDiskSpace(job, { statfs: statfs(25) }));
    assert.deepEqual(asked, [cwd, cwd]);
  });
});

describe("compute: reading the machine", () => {
  it("reads the owner's idle time, the GPU and Unity from macOS's tools", () => {
    assert.equal(parseHidIdle('  |   "HIDIdleTime" = 5675649611791\n'), 5_675_650);
    assert.equal(parseHidIdle("nothing"), null);
    assert.equal(parseMacGpu('"PerformanceStatistics" = {"Device Utilization %"=19,"x"=1}\n{"Device Utilization %"=44}'), 44);
    const ps = parsePs("  10     1 /Applications/Unity Hub.app/Contents/MacOS/Unity Hub\n  20     1 /Applications/Unity/6000.0/Unity.app/Contents/MacOS/Unity\n  21    20 /Applications/Unity/6000.0/Unity.app/Contents/MacOS/Unity\n");
    assert.equal(ps[0].name, "/Applications/Unity Hub.app/Contents/MacOS/Unity Hub");
    // The hub is not an editor, and an editor's own import worker is not a second one.
    assert.deepEqual(countWatched(ps), { "unity-editor": 1 });
  });

  it("reads the same from Windows's one script", () => {
    assert.deepEqual(parseWindowsPresence("idle|4200\r\nproc|10|4|Unity.exe\r\nproc|11|10|Unity.exe\r\nproc|30|4|Unity.exe\r\n"), { ownerIdleMs: 4200, outside: { "unity-editor": 2 } });
    assert.deepEqual(parseWindowsPresence("idle|-1\r\n"), { ownerIdleMs: null, outside: {} });
  });

  it("leaves out what can't be read instead of failing", async () => {
    const failing = async () => ({ ok: false, stdout: "", missing: true });
    for (const platform of ["darwin", "win32", "linux"]) {
      const r = await takeReading({ platform, probe: failing, sleep: async () => {}, env: {} });
      assert.deepEqual([r.gpuPercent, r.ownerIdleMs, r.outside], [null, null, {}], platform);
      assert.ok(r.ramTotalGb > 0);
    }
  });

  it("is taken once for everyone who asks at the same time, and again only when it is old", async () => {
    const machineFile = path.join(tempDir("gd-machine-"), "compute-machine.json");
    let now = 1_000_000;
    let taken = 0;
    const deps = { machineFile, now: () => now, platform: "linux", takeReading: async () => (taken++, await new Promise((r) => setTimeout(r, 50)), { atMs: now, cpuPercent: taken * 10 }) };
    const all = await Promise.all([1, 2, 3, 4].map(() => readMachine(deps)));
    assert.equal(taken, 1);
    assert.ok(all.every((r) => r.cpuPercent === 10));
    now += 10_000;
    // Half the last sample stays in the next: one moment's dip is not a free machine.
    assert.equal((await readMachine(deps)).cpuPercent, 15);
    assert.equal(taken, 2);
  });
});

describe("compute: a command on Windows", () => {
  const env = { Path: "C:\\bin;C:\\node", PATHEXT: ".EXE;.CMD", SystemRoot: "C:\\Windows" };
  const at = (files) => ({ cwd: "C:\\repo", env, platform: "win32", exists: (p) => files.includes(p) });

  it("starts an .exe as it is, and a batch file through cmd.exe with its arguments escaped", () => {
    assert.deepEqual(startOf(["cargo", "build"], at(["C:\\bin\\cargo.EXE"])), { file: "C:\\bin\\cargo.EXE", args: ["build"] });
    const bin = "C:\\Program Files\\Codex\\codex.exe";
    assert.deepEqual(startOf([bin, "app-server"], at([bin])), { file: bin, args: ["app-server"] });
    const npm = startOf(["npm", "test", "--", "a b", "100%"], at(["C:\\node\\npm.CMD"]));
    assert.equal(npm.file, "C:\\Windows\\System32\\cmd.exe");
    assert.equal(npm.windowsVerbatimArguments, true);
    assert.deepEqual(npm.args, ["/d", "/s", "/c", '"C:\\node\\npm.CMD ^"test^" ^"--^" ^"a^ b^" ^"100^%^""']);
  });

  it("escapes quotes, trailing backslashes and cmd.exe's own signs", () => {
    assert.equal(cmdArgument('say "hi" & exit'), '^"say^ \\^"hi\\^"^ ^&^ exit^"');
    assert.equal(cmdArgument("C:\\dir\\"), '^"C:\\dir\\\\^"');
    assert.equal(cmdArgument("a&b", true), '^^^"a^^^&b^^^"');
    assert.throws(() => startOf(["npm", "a\nb"], at(["C:\\node\\npm.CMD"])), (e) => e.code === "compute-not-started");
  });

  it("starts any command as it is elsewhere", () => {
    assert.deepEqual(startOf(["npm", "a & b"], { platform: "linux" }), { file: "npm", args: ["a & b"] });
  });
});

describe("compute: the machine's reading", () => {
  it("is taken anew when its file was damaged", async () => {
    const machineFile = path.join(tempDir("gd-machine-"), "compute-machine.json");
    writeFileSync(machineFile, "\0\0\0");
    const reading = { atMs: Date.now(), cpuPercent: 12 };
    const deps = { machineFile, takeReading: async () => reading };
    const taken = { ...reading, cpuRecent: [[reading.atMs, 12]] };
    assert.deepEqual(await readMachine(deps), taken);
    assert.deepEqual(await readMachine({ ...deps, takeReading: () => assert.fail("the shared one still does") }), taken);
  });
});

describe("compute: the queue's file", () => {
  it("is never taken for empty because it couldn't be read just then", () => {
    const computeFile = path.join(tempDir("gd-queue-"), "compute-queue.json");
    const job = { state: "running", joinedAtMs: 1, estimateMs: 1, locks: [] };
    updateComputeQueue((q) => void (q.jobs.a = job), { computeFile });
    const waits = [];
    const busy = (times) => ({
      computeFile,
      sleepSync: (ms) => waits.push(ms),
      readJson: (file) => {
        if (times-- > 0) throw Object.assign(new Error("busy"), { code: "EBUSY" });
        return JSON.parse(readFileSync(file, "utf8"));
      },
    });
    updateComputeQueue((q) => void (q.jobs.b = job), busy(3));
    assert.deepEqual([Object.keys(readComputeQueue({ computeFile }).jobs), waits.length], [["a", "b"], 3]);
    assert.throws(() => updateComputeQueue((q) => void (q.jobs.c = job), busy(1000)), { code: "EBUSY" });
    assert.deepEqual(Object.keys(readComputeQueue({ computeFile }).jobs), ["a", "b"]);
  });
});

describe("compute: jobs that are over", () => {
  const NOW = 10_000_000;
  const queue = (...jobs) => ({ jobs: Object.fromEntries(jobs.map((j) => [j.id, { heartbeatMs: NOW - 1_000, startedAtMs: NOW - 60_000, ...j }])) });
  const alive = (...pids) => ({ now: NOW, pidAlive: (pid) => pids.includes(pid) });

  it("drops a running job once its process and its command are both gone, and keeps one whose command goes on", () => {
    const q = queue({ id: "gone", state: "running", pid: 1, childPids: [2] }, { id: "orphan", state: "running", pid: 1, childPids: [2, 3] }, { id: "fine", state: "running", pid: 4 });
    assert.equal(prune(q, alive(3, 4)), true);
    assert.deepEqual(Object.keys(q.jobs), ["orphan", "fine"]);
  });

  it("keeps a waiting job's place for a quarter of an hour after its process went", () => {
    const q = queue({ id: "w", state: "waiting", pid: 1 });
    prune(q, alive());
    assert.equal(q.jobs.w.state, "left");
    prune(q, { ...alive(), now: NOW + 14 * 60_000 });
    assert.ok(q.jobs.w);
    prune(q, { ...alive(), now: NOW + 16 * 60_000 });
    assert.deepEqual(q.jobs, {});
  });

  it("takes a live pid that stays silent for another program's, but not right after the machine slept", () => {
    const old = { id: "r", state: "running", pid: 1, childPids: [2], heartbeatMs: NOW - 3_600_000 };
    const q = queue(old);
    assert.equal(prune(q, alive(1)), false);
    assert.equal(prune(q, { ...alive(1), canJudgeSilence: true }), true);
    assert.deepEqual(q.jobs, {});
  });
});

describe("path patterns", () => {
  it("match within a part, across parts and either of two", () => {
    const yes = [["src/**", "src/a/b.js"], ["**/*.md", "README.md"], ["**/*.md", "docs/a/b.md"], ["lib/*.js", "lib/a.js"], ["*.{yml,yaml}", "x.yaml"], ["a?.txt", "ab.txt"], ["Builds/*", "Builds/v1.0 (x)"]];
    const no = [["lib/*.js", "lib/a/b.js"], ["src/**", "srcs/a"], ["*.md", "docs/a.md"], ["a.js", "abjs"], ["a?.txt", "a/.txt"]];
    for (const [p, s] of yes) assert.ok(globRegExp(p).test(s), `${p} ${s}`);
    for (const [p, s] of no) assert.ok(!globRegExp(p).test(s), `${p} ${s}`);
  });
});
