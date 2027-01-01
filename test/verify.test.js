// `verify` and the gate by a repository's own policy (.grokbot-dispatcher/verify.json): targeted checks for what changed,
// the full suite once and where the repository runs it. Real git repositories, through the real CLI or runGate.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { runGate } from "../lib/repo/gate.js";
import { testCounts } from "../lib/repo/test-counts.js";
import { commandsFor } from "../lib/repo/verify.js";
import { fullRunsHere, parsePolicy, targetedChecks } from "../lib/repo/verify-policy.js";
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
    await verify(r);
    assert.equal(ran(r).length, 2, "a failure is never reused");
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
    writeFileSync(path.join(r.wt, ".grokbot-dispatcher", "verify.json"), '{"checks":{"a":{"run":"npm test"}}}');
    const broken = await verify(r);
    assert.equal(broken.json.code, "verify-policy-invalid");
    assert.match(broken.json.error, /checks\.a\.run is not a list of words/);
  });
});

describe("the gate by a repository's policy", () => {
  const gate = async (r, head = r.head) => {
    const { run } = fakeGh(prFields(head));
    const files = { computeFile: path.join(r.root, "queue.json"), verifyFile: path.join(r.root, "passes.json"), logsDir: path.join(r.root, "logs") };
    return runGate({ pr: 7, repoPath: r.wt }, { ...quick, ...files, run });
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
