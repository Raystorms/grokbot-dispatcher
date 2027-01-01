// `gate --pr <n>`: read-only checks that a PR is ready to merge, against real git repositories and a fake gh.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { guardChildProcesses } from "./helpers/child-guard.js";
import { commitFile, fakeGh, gitIn, makeRepos, prFields, quick, testScript } from "./repo-helpers.js";
import { runGate } from "../lib/repo/gate.js";
import { testCounts } from "../lib/repo/test-counts.js";
import { leftoverProcesses, processesInside } from "../lib/repo/leftovers.js";
import { runProcess } from "../lib/repo/run.js";
import { spawn } from "node:child_process";

guardChildProcesses();

const statusOf = (gate) => Object.fromEntries(gate.checks.map((c) => [c.name, c.status]));

describe("gate", () => {
  it("passes a ready PR from its repository's main checkout, with test counts and the head sha", async () => {
    const r = makeRepos({ test: testScript({ tests: 12, pass: 11, fail: 0 }) });
    mkdirSync(path.join(r.wt, "scripts"));
    writeFileSync(path.join(r.wt, "scripts", "privacy-scan.mjs"), "if (!process.argv.includes('origin/main')) process.exit(2);\n");
    gitIn(r.wt, "add", "scripts");
    gitIn(r.wt, "commit", "-q", "-m", "scan");
    gitIn(r.wt, "push", "-q", "origin", "feature");
    const head = gitIn(r.wt, "rev-parse", "HEAD");
    const { run, calls } = fakeGh(prFields(head));
    const gate = await runGate({ pr: 7, repoPath: r.app }, { ...quick, run });
    assert.equal(gate.passed, true, JSON.stringify(gate.checks));
    assert.deepEqual(statusOf(gate), { checkout: "pass", fetch: "pass", head: "pass", "up-to-date": "pass", clean: "pass", privacy: "pass", tests: "pass", leftovers: "pass", mergeable: "pass" });
    assert.equal(gate.checkout, r.wt);
    assert.equal(gate.headSha, head);
    assert.deepEqual([gate.tests.tests, gate.tests.pass, gate.tests.fail], [12, 11, 0]);
    assert.match(gate.summary, /gate passed, tests 11\/12 passed/);
    assert.ok(calls.every((a) => a[1] === "view"), "only reads the PR");
  });

  it("changes nothing in the checkout", async () => {
    const r = makeRepos();
    writeFileSync(path.join(r.wt, "notes.txt"), "mine\n");
    const before = [gitIn(r.wt, "rev-parse", "HEAD"), gitIn(r.wt, "status", "--porcelain"), gitIn(r.app, "branch", "--list"), readFileSync(path.join(r.wt, "notes.txt"), "utf8")];
    const { run } = fakeGh(prFields(r.head));
    const gate = await runGate({ pr: 7, repoPath: r.wt }, { ...quick, run });
    assert.equal(statusOf(gate).clean, "fail", "an untracked file is not a clean tree");
    const after = [gitIn(r.wt, "rev-parse", "HEAD"), gitIn(r.wt, "status", "--porcelain"), gitIn(r.app, "branch", "--list"), readFileSync(path.join(r.wt, "notes.txt"), "utf8")];
    assert.deepEqual(after, before);
  });

  it("fails a stale branch, a head that isn't the PR's, or a dirty tree, and then doesn't run the tests", async () => {
    const r = makeRepos({ test: "node -e \"require('fs').writeFileSync('ran.txt','')\"" });
    commitFile(r.app, "base.txt", "moved on\n", { push: "main" });
    const { run } = fakeGh(prFields("0".repeat(40)));
    writeFileSync(path.join(r.wt, "feature.txt"), "edited\n");
    const gate = await runGate({ pr: 7, repoPath: r.wt }, { ...quick, run });
    const s = statusOf(gate);
    assert.deepEqual([s.head, s["up-to-date"], s.clean, s.tests, s.leftovers], ["fail", "fail", "fail", "skip", "skip"]);
    assert.equal(gate.passed, false);
    assert.match(gate.summary, /gate failed \(head, up-to-date, clean\)/);
    assert.throws(() => readFileSync(path.join(r.wt, "ran.txt")), "the tests never ran");
  });

  it("fails failing tests, with the counts and the end of their output", async () => {
    const r = makeRepos({ test: testScript({ tests: 4, pass: 3, fail: 1, code: 1 }) });
    const { run } = fakeGh(prFields(r.head));
    const gate = await runGate({ pr: 7, repoPath: r.wt }, { ...quick, run });
    const tests = gate.checks.find((c) => c.name === "tests");
    assert.equal(tests.status, "fail");
    assert.match(tests.detail, /3\/4 passed, 1 failed/);
    assert.equal(gate.tests.exitCode, 1);
  });

  it("stops a test run past its timeout", async () => {
    const r = makeRepos({ test: "node -e \"setInterval(()=>{},1000)\"" });
    const { run } = fakeGh(prFields(r.head));
    const gate = await runGate({ pr: 7, repoPath: r.wt }, { ...quick, run, testTimeoutMs: 1500 });
    const tests = gate.checks.find((c) => c.name === "tests");
    assert.equal(tests.status, "fail");
    assert.equal(gate.tests.timedOut, true);
  });

  it("names a test helper the run left behind", async () => {
    const r = makeRepos();
    const { run } = fakeGh(prFields(r.head));
    let scans = 0;
    const helper = { pid: 4242, cmd: `node ${path.join(r.wt, "test", "tray-fake-helper.mjs")} stay` };
    const scan = async () => (scans++ === 0 ? [] : [helper]);
    const gate = await runGate({ pr: 7, repoPath: r.wt }, { ...quick, run, scan });
    const left = gate.checks.find((c) => c.name === "leftovers");
    assert.equal(left.status, "fail");
    assert.match(left.detail, /4242 .*tray-fake-helper/);
  });

  it("asks GitHub again while it works out mergeability, and fails a PR it won't merge", async () => {
    const r = makeRepos();
    const unknownThenClean = fakeGh((n) => prFields(r.head, n < 2 ? { mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN" } : {}));
    assert.equal((await runGate({ pr: 7, repoPath: r.wt }, { ...quick, run: unknownThenClean.run })).passed, true);
    const conflicted = fakeGh(prFields(r.head, { mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }));
    const gate = await runGate({ pr: 7, repoPath: r.wt }, { ...quick, run: conflicted.run });
    assert.match(gate.checks.find((c) => c.name === "mergeable").detail, /mergeable is CONFLICTING; merge state is DIRTY/);
    const draft = fakeGh(prFields(r.head, { isDraft: true }));
    assert.match((await runGate({ pr: 7, repoPath: r.wt }, { ...quick, run: draft.run })).checks.at(-1).detail, /draft/);
  });

  it("fails a branch the base moved past while the tests ran, though GitHub still says CLEAN", async () => {
    const r = makeRepos();
    const gh = fakeGh(prFields(r.head));
    const run = async (cmd, args, opts) => {
      if (args[0] === "test") commitFile(r.app, "landed.txt", "another PR\n", { push: "main" });
      return gh.run(cmd, args, opts);
    };
    const gate = await runGate({ pr: 7, repoPath: r.wt }, { ...quick, run });
    const upToDate = gate.checks.find((c) => c.name === "up-to-date");
    assert.equal(upToDate.status, "fail");
    assert.match(upToDate.detail, /moved on while the gate ran/);
    assert.equal(gate.passed, false);
  });

  it("judges the base against the gated commit, not a checkout that took the new base in meanwhile", async () => {
    const r = makeRepos();
    const gh = fakeGh(prFields(r.head));
    const run = async (cmd, args, opts) => {
      if (args[0] === "test") {
        commitFile(r.app, "landed.txt", "another PR\n", { push: "main" });
        gitIn(r.wt, "merge", "-q", "--no-edit", "main");
      }
      return gh.run(cmd, args, opts);
    };
    const gate = await runGate({ pr: 7, repoPath: r.wt }, { ...quick, run });
    assert.equal(gate.checks.find((c) => c.name === "up-to-date").status, "fail", "GitHub still has the old head");
  });

  it("fails a PR whose head moved while it was gated", async () => {
    const r = makeRepos();
    const { run } = fakeGh((n) => prFields(n === 0 ? r.head : "f".repeat(40)));
    const gate = await runGate({ pr: 7, repoPath: r.wt }, { ...quick, run });
    assert.equal(gate.passed, false);
    assert.match(gate.checks.at(-1).detail, /head moved to ffffffffffff/);
  });

  it("fails when no checkout has the PR's branch or its head commit", async () => {
    const r = makeRepos();
    const { run } = fakeGh(prFields("0".repeat(40), { headRefName: "elsewhere" }));
    const gate = await runGate({ pr: 7, repoPath: r.app }, { ...quick, run });
    assert.equal(statusOf(gate).checkout, "fail");
    assert.equal(gate.checkout, null);
    assert.equal(gate.passed, false);
  });

  it("passes a thread that pushed its local branch under another name, by the PR's head commit", async () => {
    const r = makeRepos();
    // The thread's worktree is on `feature`; it pushed that as `renamed`, which the PR's head ref names.
    gitIn(r.wt, "push", "-q", "origin", "feature:renamed");
    const { run, calls } = fakeGh(prFields(r.head, { headRefName: "renamed" }));
    for (const from of [r.app, r.wt]) {
      const gate = await runGate({ pr: 7, repoPath: from }, { ...quick, run });
      assert.equal(gate.passed, true, JSON.stringify(gate.checks));
      assert.equal(gate.checkout, r.wt);
      assert.deepEqual([gate.branch, gate.localBranch], ["renamed", "feature"]);
      assert.match(gate.checks.find((c) => c.name === "checkout").detail, /local branch feature, pushed as renamed/);
      assert.match(gate.checks.find((c) => c.name === "fetch").detail, /origin\/renamed/);
    }
    assert.ok(calls.every((a) => a[1] === "view"), "only reads the PR");
  });

  it("prefers the checkout at the PR's head over a stale one on a branch of the same name", async () => {
    const r = makeRepos();
    // A second worktree on a local `renamed` that never got the thread's commit; the PR's head is the thread's.
    const stale = `${r.root}/app-stale`;
    gitIn(r.app, "worktree", "add", "-q", "-b", "renamed", stale, "main");
    gitIn(r.wt, "push", "-q", "origin", "feature:renamed");
    const { run } = fakeGh(prFields(r.head, { headRefName: "renamed" }));
    const gate = await runGate({ pr: 7, repoPath: r.app }, { ...quick, run });
    assert.equal(gate.checkout, r.wt);
    assert.equal(gate.passed, true, JSON.stringify(gate.checks));
  });

  it("never takes the base's checkout, nor an untracked branch, over the branch that tracks the PR's head ref at its commit", async () => {
    const r = makeRepos();
    gitIn(r.wt, "push", "-q", "-u", "origin", "feature:renamed");
    // The main checkout's main, and another worktree's branch, are at the PR's head commit too.
    gitIn(r.app, "merge", "-q", "--ff-only", "feature");
    const other = `${r.root}/app-other`;
    gitIn(r.app, "worktree", "add", "-q", "-b", "other", other, "feature");
    const { run } = fakeGh(prFields(r.head, { headRefName: "renamed" }));
    for (const from of [r.app, other]) {
      const gate = await runGate({ pr: 7, repoPath: from }, { ...quick, run });
      assert.deepEqual([gate.checkout, gate.localBranch], [r.wt, "feature"], from);
    }
  });

  it("finds a branch that tracks the PR's head ref though its head is behind, and fails only its head check", async () => {
    const r = makeRepos();
    gitIn(r.wt, "push", "-q", "-u", "origin", "feature:renamed");
    const { run } = fakeGh(prFields("1".repeat(40), { headRefName: "renamed" }));
    const gate = await runGate({ pr: 7, repoPath: r.app }, { ...quick, run });
    assert.equal(gate.checkout, r.wt);
    assert.equal(statusOf(gate).head, "fail");
  });
});

describe("gate's parts", () => {
  it("reads node's test counts in TAP and in its spec reporter", () => {
    assert.deepEqual(testCounts("ok 1\n# tests 5\n# suites 2\n# pass 4\n# fail 1\n# duration_ms 812.5\n"), { tests: 5, suites: 2, pass: 4, fail: 1, durationMs: 813 });
    assert.deepEqual(testCounts("ℹ tests 9\nℹ pass 9\nℹ fail 0\n"), { tests: 9, pass: 9, fail: 0 });
    assert.equal(testCounts("no summary"), null);
  });

  it("finds the processes inside a checkout, never this process or its ancestors", async () => {
    const table = [
      { pid: 1, ppid: 0, cmd: "launchd", cwd: "/" },
      { pid: 10, ppid: 1, cmd: "zsh", cwd: "/Users/me/app-wt-CoreBot-1" },
      { pid: 11, ppid: 10, cmd: "node gate", cwd: "/Users/me/app-wt-CoreBot-1" },
      { pid: 20, ppid: 1, cmd: "node /Users/me/app-wt-CoreBot-1/test/tray-fake-helper.mjs", cwd: "/" },
      { pid: 21, ppid: 1, cmd: "node /Users/me/app-wt-CoreBot-10/x.js", cwd: "/Users/me/app-wt-CoreBot-10" },
      { pid: 22, ppid: 1, cmd: "vite", cwd: "/Users/me/app-wt-CoreBot-1/web" },
    ];
    const found = await processesInside("/Users/me/app-wt-CoreBot-1", { table: async () => table, pid: 11, platform: "darwin" });
    assert.deepEqual(found.map((p) => p.pid), [20, 22]);
    assert.deepEqual(leftoverProcesses([{ pid: 22, cmd: "vite" }, found[0]], found).map((p) => p.pid), [20], "a helper counts even when it was there before");
  });

  it("counts only orphans: another agent's test run in the same checkout meanwhile is not a leftover", async () => {
    const wt = "/Users/me/app-wt-CoreBot-1";
    const table = [
      { pid: 1, ppid: 0, cmd: "/sbin/launchd", cwd: "/" },
      { pid: 30, ppid: 1, cmd: "codex app-server", cwd: "/Users/me" },
      { pid: 31, ppid: 30, cmd: "zsh", cwd: wt },
      { pid: 32, ppid: 31, cmd: "node --test", cwd: wt },
      { pid: 33, ppid: 32, cmd: `node ${wt}/test/tray-fake-helper.mjs`, cwd: wt },
      { pid: 40, ppid: 1, cmd: `node ${wt}/test/tray-fake-helper.mjs`, cwd: wt },
      { pid: 41, ppid: 40, cmd: "node child", cwd: wt },
      { pid: 50, ppid: 777, cmd: "node gone-parent", cwd: wt },
    ];
    const found = await processesInside(wt, { table: async () => table, pid: 99, platform: "darwin" });
    assert.deepEqual(leftoverProcesses([], found).map((p) => p.pid), [40, 41, 50]);
  });

  it("on Windows, a parent pid reused by a newer process doesn't keep an orphan from counting", async () => {
    const wt = "C:\\Users\\me\\app-wt-CoreBot-1";
    const table = [
      { pid: 8, ppid: 4, cmd: "explorer.exe", cwd: "C:\\Windows", createdMs: 1000 },
      { pid: 60, ppid: 8, cmd: "node x.js", cwd: wt, createdMs: 5000 },
      { pid: 61, ppid: 70, cmd: "node left.js", cwd: wt, createdMs: 5000 },
      { pid: 70, ppid: 8, cmd: "notepad.exe", cwd: "C:\\", createdMs: 9000 },
    ];
    const found = await processesInside(wt, { table: async () => table, pid: 99, platform: "win32" });
    assert.deepEqual(found.map((p) => [p.pid, p.orphan]), [[60, false], [61, true]]);
  });

  it("compares Windows paths without case and either slash", async () => {
    const table = [{ pid: 5, ppid: 1, cmd: "node C:/Users/me/App-wt-CoreBot-1/test/x.js", cwd: "" }, { pid: 6, ppid: 1, cmd: "x", cwd: "c:\\users\\me\\app-wt-corebot-1\\sub" }];
    const found = await processesInside("C:\\Users\\me\\app-wt-CoreBot-1", { table: async () => table, pid: 99, platform: "win32" });
    assert.deepEqual(found.map((p) => p.pid), [5, 6]);
  });

  it("sees a real process left running in the checkout", { skip: process.platform === "win32" && "the Windows scan has its own tests" }, async () => {
    const r = makeRepos();
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: r.wt, stdio: "ignore" });
    try {
      await new Promise((resolve) => child.once("spawn", resolve));
      const found = await processesInside(r.wt);
      // On Linux the scan needs neither lsof nor anything else that may be missing: it must see the child, not shrug.
      if (process.platform === "linux") assert.ok(found, "the scan can tell on Linux");
      assert.ok(found === null || found.some((p) => p.pid === child.pid), JSON.stringify(found));
    } finally {
      child.kill();
      await new Promise((resolve) => child.once("exit", resolve));
    }
  });

  describe("without a process table it can't tell, rather than finding nothing", () => {
    const wt = "/Users/me/app-wt-CoreBot-1";
    const ps = async () => ({ stdout: ` 1 0 /sbin/init\n 50 1 node server.js\n 51 1 sleep 100\n` });
    const fakeProc = (links) => ({
      readdir: async () => ["1", "50", "51", "self", "cpuinfo"],
      readlink: async (p) => {
        const v = links[p.split("/")[2]];
        if (!v) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
        return v;
      },
    });

    it("a cwd table that can't be built is null, not an empty one that puts every process outside", async () => {
      assert.equal(await processesInside(wt, { exec: ps, platform: "darwin", cwdTable: async () => null }), null);
      const lsofMissing = async (cmd) => {
        if (cmd === "lsof") throw Object.assign(new Error("spawn lsof ENOENT"), { code: "ENOENT" });
        return ps();
      };
      assert.equal(await processesInside(wt, { exec: lsofMissing, platform: "darwin" }), null);
    });

    it("on Linux a process is found from a fake /proc, with lsof never asked for", async () => {
      const exec = async (cmd) => {
        assert.equal(cmd, "ps", "no lsof on Linux");
        return ps();
      };
      const found = await processesInside(wt, { exec, platform: "linux", pid: 999, procFs: fakeProc({ 1: "/", 50: `${wt}/web`, 51: "/tmp" }) });
      assert.deepEqual(found.map((p) => [p.pid, p.orphan]), [[50, true]]);
    });

    it("on Linux an unreadable /proc is null, whether it can't be listed or no link in it can be read", async () => {
      const exec = async () => ps();
      const unlisted = { readdir: async () => { throw new Error("ENOENT"); }, readlink: async () => "/" };
      assert.equal(await processesInside(wt, { exec, platform: "linux", procFs: unlisted }), null);
      assert.equal(await processesInside(wt, { exec, platform: "linux", procFs: fakeProc({}) }), null);
    });

    it("the gate then skips its leftovers check as unknown", async () => {
      const r = makeRepos();
      const { run } = fakeGh(prFields(r.head));
      const blind = await runGate({ pr: 7, repoPath: r.wt }, { ...quick, run, scan: async () => null });
      const left = blind.checks.find((c) => c.name === "leftovers");
      assert.equal(left.status, "skip");
      assert.match(left.detail, /process table could not be read/);
    });
  });

  it("runs a command that can't start, or doesn't end, without throwing", async () => {
    const missing = await runProcess("grokbot-no-such-command", [], { cwd: process.cwd(), timeoutMs: 5_000 });
    assert.equal(missing.code, null);
    assert.ok(missing.error);
    const slow = await runProcess(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: process.cwd(), timeoutMs: 300 });
    assert.equal(slow.timedOut, true);
  });
});
