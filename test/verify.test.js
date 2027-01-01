// `verify` and the gate by a repository's own policy (.grokbot-dispatcher/verify.json): targeted checks for what changed,
// the full suite once and where the repository runs it. Real git repositories, through the real CLI or runGate.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { runGate } from "../lib/repo/gate.js";
import { watchLeftovers } from "../lib/repo/leftovers.js";
import { runProcess } from "../lib/repo/run.js";
import { changesFrom } from "../lib/repo/same-code.js";
import { testCounts } from "../lib/repo/test-counts.js";
import { commandsFor, policyOnOrigin, runChecks, verify as verifyHere } from "../lib/repo/verify.js";
import { fullRunsHere, parsePolicy, targetedChecks, usesVerify } from "../lib/repo/verify-policy.js";
import { readComputeQueue, updateComputeQueue } from "../lib/state/compute-store.js";
import { runCli } from "./cli-env.js";
import { guardChildProcesses } from "./helpers/child-guard.js";
import { commitFile, fakeGh, gitIn, makeRepos, prFields, quick } from "./repo-helpers.js";

guardChildProcesses();

const ranFile = (r) => path.join(r.root, "ran.txt");
/** A check that notes each run in `ran.txt` next to the repositories, with the files it was given. */
function noting(r, name, exit = 0) {
  const counts = exit ? "# tests 4\\n# pass 3\\n# fail 1" : "# tests 4\\n# pass 4\\n# fail 0";
  const note = `require('fs').appendFileSync(${JSON.stringify(ranFile(r))}, ${JSON.stringify(name)} + ' ' + process.argv.slice(1).join(',') + '\\n')`;
  return [process.execPath, "-e", `${note}; console.log('${counts}'); process.exit(${exit})`];
}
const ran = (r) => (existsSync(ranFile(r)) ? readFileSync(ranFile(r), "utf8").trim().split("\n").map((l) => l.trim()) : []);

/** The repositories with `policy(r)` committed on `where` ("feature": only on the branch; "main": on both). */
function withPolicy(policy, { where = "feature" } = {}) {
  const r = makeRepos();
  const add = (dir, push) => {
    mkdirSync(path.join(dir, ".grokbot-dispatcher"), { recursive: true });
    return commitFile(dir, ".grokbot-dispatcher/verify.json", JSON.stringify(policy(r)), { push });
  };
  if (where === "main") {
    add(r.app, "main");
    gitIn(r.wt, "merge", "-q", "main");
    gitIn(r.wt, "push", "-q", "origin", "feature");
  } else add(r.wt, "feature");
  r.head = gitIn(r.wt, "rev-parse", "HEAD");
  writeFileSync(path.join(r.home, ".grokbot-dispatcher", "settings.json"), JSON.stringify({ compute: { watchMachine: false } }));
  return r;
}
/** Fills the queue in `file` with a job of this process until `free()`. */
function busyQueue(file) {
  const now = Date.now();
  const job = { id: "job_x", state: "running", kind: "benchmark", label: "another job", exclusive: true, locks: [], cpu: 100, gpu: 0, ramGb: 1, pid: process.pid, cwd: path.dirname(file), estimateMs: 1e6, joinedAtMs: now, startedAtMs: now, heartbeatMs: now };
  updateComputeQueue((q) => void (q.jobs.job_x = job), { computeFile: file });
  return {
    free: () => updateComputeQueue((q) => void delete q.jobs.job_x, { computeFile: file }),
    async waiting(count) {
      for (let i = 0; i < 400; i++) {
        if (Object.values(readComputeQueue({ computeFile: file }).jobs).filter((j) => j.state === "waiting").length === count) return;
        await new Promise((done) => setTimeout(done, 25));
      }
      assert.fail(`never ${count} waiting`);
    },
  };
}
const queueFile = (r) => path.join(r.home, ".grokbot-dispatcher", "compute-queue.json");

const verify = (r, ...args) => runCli(["verify", "--repo-path", r.wt, ...args], { home: r.home });

describe("verify: targeted checks", () => {
  const policy = (r) => ({
    checks: { lint: { run: [...noting(r, "lint"), "{files}"] }, unit: { run: noting(r, "unit") }, docs: { run: noting(r, "docs") } },
    targeted: [{ paths: ["src/**"], checks: ["lint", "unit"] }, { paths: ["docs/**"], checks: ["docs"] }, { paths: [".grokbot-dispatcher/**", "*.txt"], checks: [] }],
    otherwise: ["unit"],
  });

  it("runs what the changed files call for, committed or not, with the files it is for", async () => {
    const r = withPolicy(policy);
    mkdirSync(path.join(r.wt, "src"));
    commitFile(r.wt, "src/a.js", "1\n");
    writeFileSync(path.join(r.wt, "src", "b.js"), "2\n");
    const out = await verify(r);
    assert.equal(out.code, 0, out.stderr);
    assert.deepEqual(ran(r), ["lint src/a.js,src/b.js", "unit"]);
    assert.deepEqual([out.json.mode, out.json.base, out.json.clean], ["targeted", "origin/main", false]);
    assert.deepEqual(out.json.checks.map((c) => [c.name, c.status, c.counts.pass]), [["lint", "pass", 4], ["unit", "pass", 4]]);
  });

  it("runs nothing when the policy lists no check for the changes, and `otherwise` for files no rule names", async () => {
    const r = withPolicy(policy);
    const nothing = await verify(r);
    assert.deepEqual([nothing.code, nothing.json.checks], [0, []]);
    assert.match(nothing.json.summary, /no check is listed for these changes/);
    commitFile(r.wt, "Makefile", "all:\n");
    await verify(r);
    assert.deepEqual(ran(r), ["unit"]);
  });

  it("doesn't run a check again on code it passed on, and does after a commit or with --force", async () => {
    const r = withPolicy(policy);
    commitFile(r.wt, "Makefile", "all:\n");
    await verify(r);
    const again = await verify(r);
    assert.deepEqual([again.json.checks[0].reused, again.json.checks[0].status, ran(r).length], [true, "pass", 1]);
    await verify(r, "--force");
    assert.equal(ran(r).length, 2);
    commitFile(r.wt, "Makefile", "all: x\n");
    await verify(r);
    assert.equal(ran(r).length, 3);
  });

  it("fails with the check's counts, the end of its output and its whole log", async () => {
    const r = withPolicy((x) => ({ checks: { unit: { run: noting(x, "unit", 1) } }, otherwise: ["unit"] }));
    const out = await verify(r);
    assert.deepEqual([out.code, out.json.code], [1, "verify-failed"]);
    const [check] = out.json.verify.checks;
    assert.deepEqual([check.status, check.exitCode, check.counts.fail], ["fail", 1, 1]);
    assert.match(check.tail, /# fail 1/);
    assert.match(readFileSync(check.log, "utf8"), /# tests 4/);
    // A log of each run, for two days.
    const old = new Date(Date.now() - 3 * 86_400_000);
    writeFileSync(path.join(path.dirname(check.log), "old.log"), "x");
    utimesSync(path.join(path.dirname(check.log), "old.log"), old, old);
    const again = (await verify(r)).json.verify.checks[0];
    assert.equal(ran(r).length, 2, "a failure is never reused");
    assert.notEqual(again.log, check.log);
    assert.deepEqual([check.log, again.log, path.join(path.dirname(check.log), "old.log")].map(existsSync), [true, true, false]);
  });
});

describe("verify --full", () => {
  const full = (when, more = {}) => (r) => ({ checks: { suite: { run: noting(r, "suite") } }, full: { checks: ["suite"], when, ...more } });

  it("runs once on the final commit, however often it is asked for", async () => {
    const r = withPolicy(full("final"));
    const first = await verify(r, "--full");
    const second = await verify(r, "--full");
    assert.deepEqual([first.json.checks[0].status, second.json.checks[0].reused, ran(r)], ["pass", true, ["suite"]]);
    assert.equal(second.json.commit, r.head);
    assert.match(second.json.summary, /suite already passed \(4\/4 passed\)/);
  });

  it("doesn't take a run with uncommitted changes for one on the commit", async () => {
    const r = withPolicy(full("final"));
    writeFileSync(path.join(r.wt, "extra.txt"), "x\n");
    await verify(r, "--full");
    const again = await verify(r, "--full");
    assert.deepEqual([again.json.clean, ran(r).length], [false, 2]);
  });

  it("keeps no pass for a commit whose checkout was edited while the check waited for its turn", async () => {
    const r = withPolicy(full("final"));
    const queue = busyQueue(queueFile(r));
    const run = verify(r, "--full");
    await queue.waiting(1);
    writeFileSync(path.join(r.wt, "fix.js"), "fixed\n");
    queue.free();
    const first = await run;
    assert.deepEqual([first.json.clean, first.json.checks[0].changed], [true, "fix.js changed"]);
    assert.match(first.json.summary, /the checkout changed meanwhile \(fix\.js changed\), so this is no result for that commit/);
    rmSync(path.join(r.wt, "fix.js"));
    const again = await verify(r, "--full");
    assert.deepEqual([again.json.checks[0].reused, ran(r).length], [undefined, 2]);
  });

  it("keeps a pass whose check rewrote only what the policy says it does", async () => {
    const churn = (r, more) => ({ run: [process.execPath, "-e", "require('fs').writeFileSync('.grokbot-dispatcher/verify.json', require('fs').readFileSync('.grokbot-dispatcher/verify.json', 'utf8') + ' ')"], ...more });
    for (const [more, changed] of [[{}, ".grokbot-dispatcher/verify.json changed"], [{ rewrites: [".grokbot-dispatcher/**"] }, undefined]]) {
      const r = withPolicy((x) => ({ checks: { suite: churn(x, more) }, full: { checks: ["suite"], when: "final" } }));
      assert.equal((await verify(r, "--full")).json.checks[0].changed, changed);
      gitIn(r.wt, "checkout", "-q", "--", ".");
      assert.equal(Boolean((await verify(r, "--full")).json.checks[0].reused), !changed);
    }
  });

  it("runs where the work lands by the policy's own base, or the repository's default branch", async () => {
    for (const base of [{ base: "main" }, {}]) {
      const r = withPolicy((x) => ({ ...base, ...full("landing", { into: ["main"] })(x) }));
      const out = await verify(r, "--full");
      assert.deepEqual([out.json.deferred, ran(r)], [undefined, ["suite"]]);
    }
  });

  it("starts anew with a damaged file of passes", async () => {
    const r = withPolicy(full("final"));
    writeFileSync(path.join(r.home, ".grokbot-dispatcher", "verify-results.json"), "{ half");
    assert.equal((await verify(r, "--full")).json.checks[0].status, "pass");
    assert.equal((await verify(r, "--full")).json.checks[0].reused, true);
  });

  it("runs once when it is asked for twice at the same time", async () => {
    const r = withPolicy(full("final"));
    const queue = busyQueue(queueFile(r));
    const runs = [verify(r, "--full"), verify(r, "--full")];
    await queue.waiting(2);
    queue.free();
    const checks = (await Promise.all(runs)).map((x) => x.json.checks[0]);
    assert.deepEqual([checks.map((c) => c.status), checks.filter((c) => c.reused).length, ran(r)], [["pass", "pass"], 1, ["suite"]]);
  });

  it("is left to the landing where the repository says so, unless forced", async () => {
    const r = withPolicy(full("landing", { into: ["release"] }));
    const out = await verify(r, "--full");
    assert.deepEqual([out.code, out.json.checks, ran(r)], [0, [], []]);
    assert.match(out.json.deferred, /full suite at landing \(before a merge into release\), not on feature/);
    await verify(r, "--full", "--base", "release");
    assert.deepEqual(ran(r), ["suite"]);
    await verify(r, "--full", "--force");
    assert.equal(ran(r).length, 2);
  });

  it("says how to go on in a repository without a policy, or with a broken one", async () => {
    const r = makeRepos();
    const none = await verify(r, "--full");
    assert.deepEqual([none.code, none.json.code], [1, "no-verify-policy"]);
    assert.match(none.json.hint, /repository's own instructions/);
    mkdirSync(path.join(r.wt, ".grokbot-dispatcher"));
    writeFileSync(path.join(r.wt, ".grokbot-dispatcher", "verify.json"), '{"outputs":[{"path":"Builds/*","keep":1}]}');
    const onlyOutputs = await verify(r, "--full");
    assert.deepEqual([onlyOutputs.json.code, usesVerify(r.wt)], ["no-verify-policy", false]);
    writeFileSync(path.join(r.wt, ".grokbot-dispatcher", "verify.json"), '{"checks":{"a":{"run":"npm test"}}}');
    const broken = await verify(r);
    assert.equal(broken.json.code, "verify-policy-invalid");
    assert.match(broken.json.error, /checks\.a\.run is not a list of words/);
  });
});

describe("verify, in this process", () => {
  const filesIn = (r) => ({ computeFile: path.join(r.root, "queue.json"), verifyFile: path.join(r.root, "passes.json"), logsDir: path.join(r.root, "logs") });

  it("passes when its checks did, whatever happens to the old output", async () => {
    const r = withPolicy((x) => ({ checks: { suite: { run: noting(x, "suite") } }, full: { checks: ["suite"], when: "final" }, outputs: [{ path: "*.txt", keep: 1 }] }));
    const run = async (file, args, opts) => (args.includes("ls-files") && args.includes("--literal-pathspecs") ? { code: 128, stdout: "", stderr: "fatal: no" } : runProcess(file, args, opts));
    const out = await verifyHere({ repoPath: r.wt, full: true }, { settings: { enabled: false } }, { ...filesIn(r), run });
    assert.equal(out.ok, true);
    assert.match(out.warnings[0], /^Old output was not removed: .*ls-files/);
  });

  it("is a pass even when that can't be saved", async () => {
    const r = withPolicy((x) => ({ checks: { suite: { run: noting(x, "suite") } }, full: { checks: ["suite"], when: "final" } }));
    const verifyFile = path.join(r.root, "a-folder");
    mkdirSync(verifyFile);
    const out = await verifyHere({ repoPath: r.wt, full: true }, { settings: { enabled: false } }, { ...filesIn(r), verifyFile });
    assert.deepEqual([out.ok, out.checks[0].status, typeof out.checks[0].notKept], [true, "pass", "string"]);
  });

  it("sees every changed file, however many", async () => {
    const r = makeRepos();
    const names = Array.from({ length: 4_000 }, (_, i) => `lib/${String(i).padStart(4, "0")}-${"x".repeat(80)}.js`);
    const blob = gitIn(r.wt, "rev-parse", "HEAD:package.json");
    execFileSync("git", ["update-index", "--index-info"], { cwd: r.wt, input: names.map((n) => `100644 ${blob}\t${n}\n`).join("") });
    gitIn(r.wt, "commit", "-q", "-m", "many");
    // None of them is in the working tree: each counts as deleted.
    assert.deepEqual((await changesFrom("HEAD", r.wt)).tracked, names);
  });

  it("counts only this run's waiting against its limit, not that of an earlier one whose place it got back", async () => {
    const r = makeRepos();
    const MIN = 60_000;
    let now = Date.now();
    let freeAt = Infinity;
    const deps = { ...filesIn(r), env: {}, now: () => now, pollMs: MIN, sleep: async (ms) => void (now += ms), readMachine: async () => ({ atMs: now, cpuPercent: 5, ramTotalGb: 64, ramFreeGb: 50, ownerIdleMs: 3_600_000, outside: now < freeAt ? { "unity-editor": 1 } : {} }) };
    const check = (name) => ({ check: { name, run: noting(r, name), kind: "unity", needs: { diskGb: 0 }, rewrites: [] }, files: [] });
    const state = { root: r.wt, commit: r.head, tree: r.head, branch: "feature", clean: false };
    const run = () => runChecks([check("one"), check("two")], state, { maxWaitMs: 60 * MIN, onStart: () => (freeAt = now + 2 * MIN) }, deps);
    await assert.rejects(run(), { code: "compute-wait-timeout" });
    now += 10 * MIN;
    freeAt = now + 2 * MIN;
    const checks = await run();
    assert.deepEqual(checks.map((c) => [c.name, c.status]), [["one", "pass"], ["two", "pass"]]);
    assert.ok(checks[0].waitedMs >= 70 * MIN, "what it reports is all of it");
  });

  it("waits for its turns no longer than it may for all of them together", async () => {
    const r = makeRepos();
    const MIN = 60_000;
    let now = Date.now();
    let freeAt = now + 40 * MIN;
    const deps = {
      ...filesIn(r),
      env: {},
      now: () => now,
      pollMs: MIN,
      sleep: async (ms) => void (now += ms),
      // An editor outside the queue is open for 40 minutes before each check.
      readMachine: async () => ({ atMs: now, cpuPercent: 5, ramTotalGb: 64, ramFreeGb: 50, ownerIdleMs: 3_600_000, outside: now < freeAt ? { "unity-editor": 1 } : {} }),
    };
    const check = (name) => ({ check: { name, run: noting(r, name), kind: "unity", needs: { diskGb: 0 }, rewrites: [] }, files: [] });
    const state = { root: r.wt, commit: r.head, tree: r.head, branch: "feature", clean: false };
    const waited = [];
    const onStart = (name) => {
      waited.push(name);
      freeAt = now + 40 * MIN;
    };
    await assert.rejects(runChecks([check("one"), check("two")], state, { maxWaitMs: 60 * MIN, onStart }, deps), { code: "compute-wait-timeout" });
    assert.deepEqual(waited, ["one"]);
  });
});

describe("the gate by a repository's policy", () => {
  const gate = async (r, head = r.head, deps = {}) => {
    const { run } = fakeGh(prFields(head));
    const files = { computeFile: path.join(r.root, "queue.json"), verifyFile: path.join(r.root, "passes.json"), logsDir: path.join(r.root, "logs") };
    return runGate({ pr: 7, repoPath: r.wt }, { ...quick, ...files, run, ...deps });
  };
  const testsOf = (g) => g.checks.find((c) => c.name === "tests");

  it("runs the base branch's full suite, once per commit", async () => {
    const r = withPolicy((x) => ({ checks: { suite: { run: noting(x, "suite") } }, full: { checks: ["suite"], when: "final" } }), { where: "main" });
    const first = await gate(r);
    assert.equal(first.passed, true, JSON.stringify(first.checks));
    assert.deepEqual([first.tests.policy, first.tests.pass, first.tests.tests], ["full", 4, 4]);
    const second = await gate(r);
    assert.equal(second.passed, true);
    assert.match(testsOf(second).detail, /suite passed at \d{4}-/);
    assert.deepEqual(ran(r), ["suite"]);
  });

  it("runs the targeted checks where the full suite waits for the landing", async () => {
    const r = withPolicy((x) => ({ checks: { suite: { run: noting(x, "suite") }, unit: { run: noting(x, "unit") } }, otherwise: ["unit"], full: { checks: ["suite"], when: "landing", into: ["release"] } }), { where: "main" });
    const g = await gate(r);
    assert.equal(g.passed, true, JSON.stringify(g.checks));
    assert.match(testsOf(g).detail, /^targeted checks: unit pass \(4\/4\); this repository runs its full suite at landing/);
    assert.deepEqual(ran(r), ["unit"]);
  });

  it("fails when the checkout was edited while the tests waited for their turn, with a policy or without", async () => {
    const suite = (x) => ({ checks: { suite: { run: noting(x, "suite") } }, full: { checks: ["suite"], when: "final" } });
    for (const r of [withPolicy(suite, { where: "main" }), makeRepos()]) {
      const queue = busyQueue(path.join(r.root, "queue.json"));
      const edit = () => {
        writeFileSync(path.join(r.wt, "fix.js"), "fixed\n");
        queue.free();
      };
      const g = await gate(r, r.head, { computeSettings: { watchMachine: false }, onWait: edit });
      assert.equal(g.passed, false);
      assert.equal(testsOf(g).status, "fail");
      assert.match(testsOf(g).detail, /checkout changed while .* waited for (?:its|their) turn: fix\.js changed/);
      assert.deepEqual(ran(r), []);
    }
  });

  it("fails when the tests passed on something else than the PR's head", async () => {
    const r = makeRepos();
    const { run } = fakeGh(prFields(r.head));
    const editing = async (file, args, opts) => {
      const out = await run(file, args, opts);
      if (/^npm/.test(file)) commitFile(r.wt, "fix.js", "fixed\n");
      return out;
    };
    const g = await gate(r, r.head, { run: editing });
    assert.match(testsOf(g).detail, /, but the checkout changed while they ran: it is at [0-9a-f]{12} now/);
    assert.equal(testsOf(g).status, "fail");
  });

  it("doesn't count what was started in the checkout while the tests waited as left behind by them", async () => {
    const r = makeRepos();
    const queue = busyQueue(path.join(r.root, "queue.json"));
    let running = [];
    const onWait = () => {
      running = [{ pid: 4242, cmd: "node dev-server.js", orphan: true }];
      queue.free();
    };
    const g = await gate(r, r.head, { computeSettings: { watchMachine: false }, onWait, scan: async () => running });
    assert.equal(g.checks.find((c) => c.name === "leftovers").status, "pass", JSON.stringify(g.checks));
  });

  it("runs npm test when the policy names no checks, only outputs", async () => {
    const r = withPolicy(() => ({ outputs: [{ path: "Builds/*", keep: 1 }] }), { where: "main" });
    const g = await gate(r);
    assert.deepEqual([testsOf(g).status, testsOf(g).detail], ["pass", "3/3 passed, 0 failed"]);
  });

  it("names what one check's first command left behind, when its files need several", async () => {
    const r = withPolicy((x) => ({ checks: { lint: { run: [...noting(x, "lint"), "{files}"] } }, otherwise: ["lint"] }), { where: "main" });
    for (let i = 0; i < 80; i++) writeFileSync(path.join(r.wt, `${i}-${"x".repeat(100)}.js`), "1\n");
    gitIn(r.wt, "add", "-A");
    gitIn(r.wt, "commit", "-q", "-m", "many");
    gitIn(r.wt, "push", "-q", "origin", "feature");
    const scan = async () => (ran(r).length ? [{ pid: 4242, cmd: "node server.js", orphan: true }] : []);
    const g = await gate(r, gitIn(r.wt, "rev-parse", "HEAD"), { scan });
    assert.ok(ran(r).length > 1);
    assert.match(g.checks.find((c) => c.name === "leftovers").detail, /still running: 4242 node server\.js/);
  });

  it("names what each of several checks left behind, and nothing started between them", async () => {
    const proc = (pid) => ({ pid, cmd: `node ${pid}.js`, orphan: true });
    let running = [];
    const watch = watchLeftovers("/repo", { scan: async () => running, settle: async () => {} });
    assert.equal((await watch.report()).status, "skip");
    await watch.beforeRun();
    running = [proc(1), proc(2)];
    await watch.afterRun();
    running = [proc(1), proc(3)];
    await watch.beforeRun();
    running = [proc(1), proc(3), proc(4)];
    assert.deepEqual(await watch.report(), { status: "fail", detail: "still running: 1 node 1.js; 4 node 4.js" });
  });

  it("fails when the base branch's policy can't be read, instead of going without one", async () => {
    const r = withPolicy((x) => ({ checks: { suite: { run: noting(x, "suite") } }, full: { checks: ["suite"], when: "final" } }), { where: "main" });
    const { run } = fakeGh(prFields(r.head));
    for (const broken of ["ls-tree", "show"]) {
      const g = await gate(r, r.head, { run: async (file, args, opts) => (args[0] === broken ? { code: 128, stdout: "", stderr: "fatal: no" } : run(file, args, opts)) });
      assert.deepEqual([testsOf(g).status, g.passed], ["fail", false], broken);
    }
    assert.equal(await policyOnOrigin("main", makeRepos().wt), null);
  });

  it("doesn't let a pull request loosen the policy it is judged by", async () => {
    const r = withPolicy((x) => ({ checks: { suite: { run: noting(x, "suite", 1) } }, full: { checks: ["suite"], when: "final" } }), { where: "main" });
    const head = commitFile(r.wt, ".grokbot-dispatcher/verify.json", '{"checks":{}}', { push: "feature" });
    const g = await gate(r, head);
    assert.equal(testsOf(g).status, "fail");
    assert.match(testsOf(g).detail, /suite fail \(3\/4\)/);
  });
});

describe("the policy file", () => {
  const parse = (o) => parsePolicy(JSON.stringify(o));
  const ok = { checks: { a: { run: ["x"] }, b: { run: ["y", "{files}"] } } };

  it("names the field that is wrong", () => {
    for (const [change, re] of [
      [{ targeted: [{ paths: ["a"], checks: ["nope"] }] }, /targeted\[0\]\.checks names "nope"/],
      [{ full: { checks: ["a"], when: "always" } }, /full\.when is one of final, landing, manual/],
      [{ full: { checks: ["a"], when: "landing" } }, /needs full\.branches .* or full\.into/],
      [{ full: { checks: ["b"], when: "final" } }, /full\.checks names "b", which checks only \{files\}/],
      [{ outputs: [{ path: "../other/*", keep: 1 }] }, /outputs\[0\]\.path is not a path inside/],
      [{ outputs: [{ path: "/Builds/*", keep: 1 }] }, /outputs\[0\]\.path is not a path inside/],
      [{ outputs: [{ path: "Builds/*", keep: 0 }] }, /outputs\[0\]\.keep/],
      [{ outputs: [{ path: "Builds/*" }] }, /needs keep .* or maxGb/],
      [{ checks: { a: { run: ["x"], cwd: "../other" } } }, /checks\.a\.cwd is not a folder inside/],
      [{ checks: { a: { run: ["x"], rewrites: "src" } } }, /checks\.a\.rewrites is not a list/],
      [{ checks: { "../x": { run: ["x"] } } }, /checks has the name "\.\.\/x"/],
    ]) assert.throws(() => parse({ ...ok, ...change }), (e) => e.code === "verify-policy-invalid" && re.test(e.message), JSON.stringify(change));
  });

  it("gives each check once, in the order listed, with its files", () => {
    const p = parse({ ...ok, targeted: [{ paths: ["src/**"], checks: ["b", "a"] }, { paths: ["**/*.js"], checks: ["a"] }] });
    assert.deepEqual(targetedChecks(p, ["src/x.js", "y.js"]).map(({ check, files }) => [check.name, files]), [["a", ["src/x.js", "y.js"]], ["b", ["src/x.js"]]]);
  });

  it("runs the full suite on a landing branch or into one", () => {
    const p = parse({ ...ok, full: { checks: ["a"], when: "landing", branches: ["release/*"], into: ["main"] } });
    for (const [branch, into, runs] of [["release/1", "dev", true], ["feature", "main", true], ["feature", "dev", false], [null, null, false]]) assert.equal(fullRunsHere(p, { branch, into }).runs, runs, `${branch} ${into}`);
    assert.equal(fullRunsHere(parse({ ...ok, full: { checks: ["a"], when: "manual" } }), { branch: "main", into: null }).runs, false);
  });

  it("names the files as seen from the folder the check runs in", () => {
    assert.deepEqual(commandsFor({ run: ["lint", "{files}"], cwd: "web" }, ["web/src/a.ts", "web/-b.ts", "shared/c.ts"]), [["lint", "src/a.ts", "./-b.ts", "../shared/c.ts"]]);
  });

  it("splits many files over several runs, and keeps a name from reading as an option", () => {
    const files = Array.from({ length: 500 }, (_, i) => `src/some/long/folder/file-${i}.js`);
    const commands = commandsFor({ run: ["lint", "{files}", "--fix"] }, ["-rf", ...files]);
    assert.ok(commands.length > 1);
    assert.deepEqual(commands.flatMap((c) => c.slice(1, -1)), ["./-rf", ...files]);
    assert.ok(commands.every((c) => c[0] === "lint" && c.at(-1) === "--fix" && c.join(" ").length < 8_000));
  });
});

describe("test counts", () => {
  it("reads pytest, cargo, vitest and jest summaries", () => {
    const count = (text) => {
      const c = testCounts(text);
      return c && [c.tests, c.pass, c.fail, c.skipped];
    };
    assert.deepEqual(count("....\n====== 2 failed, 183 passed, 1 skipped in 12.30s ======\n"), [186, 183, 2, 1]);
    assert.deepEqual(count("test result: ok. 10 passed; 0 failed; 1 ignored; 0 measured\n...\ntest result: FAILED. 3 passed; 1 failed; 0 ignored\n"), [15, 13, 1, 1]);
    assert.deepEqual(count("\u001b[2m Test Files \u001b[22m 2 passed (2)\n\u001b[2m      Tests \u001b[22m \u001b[32m12 passed\u001b[39m (12)\n"), [12, 12, 0, 0]);
    assert.deepEqual(count("Tests:       1 failed, 11 passed, 12 total\n"), [12, 11, 1, 0]);
    assert.equal(count("3 passed the door"), null);
  });
});
