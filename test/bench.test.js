import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { planOf, remaining, transcriptHomes, withResult } from "../bench/run.mjs";
import { failedTests, judge, runCheck } from "../bench/lib/check.mjs";
import { isBusy, routedContext } from "../bench/lib/harness.mjs";
import { runBatch } from "../bench/lib/batch.mjs";
import { withHome } from "./cli-env.js";
import { session } from "./harness-helpers.js";
import { cleanEnv, findProgram, run, spawnPlan } from "../bench/lib/proc.mjs";
import { median, renderReport, summarize } from "../bench/lib/report.mjs";
import { BENCH, FIXTURE, TASKS, filesIn, promptOf, solutionOf, suiteHashes } from "../bench/lib/suite.mjs";
import { claudeCalls, codexCalls, comparisonError, usageOf } from "../bench/lib/usage.mjs";
import { addWorktree, checkWorkDir, prepareRepo, removeWorktree } from "../bench/lib/workspace.mjs";
import { ROOT } from "./docs-helpers.js";

const TMP = mkdtempSync(path.join(tmpdir(), "bench-test-"));
after(() => rmSync(TMP, { recursive: true, force: true, maxRetries: 5 }));

const jsonl = (rows) => `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
const put = (file, text) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
};

describe("bench tasks", () => {
  for (const { id } of TASKS) {
    it(`${id}: the check fails on the fixture and passes on the solution`, async () => {
      const dir = path.join(TMP, `task-${id}`);
      cpSync(FIXTURE, dir, { recursive: true });
      const before = await runCheck(id, dir);
      assert.ok(before.length > 0 && !before.includes("the check could not run"), JSON.stringify(before));
      cpSync(solutionOf(id), dir, { recursive: true });
      assert.deepEqual(await runCheck(id, dir), []);
      const own = await run(process.execPath, ["--test"], { cwd: dir });
      assert.equal(own.code, 0, own.stdout);
    });
  }

  it("has a row for every task folder, and the same hash whatever the line endings", () => {
    assert.deepEqual(readdirSync(path.join(BENCH, "tasks")).sort(), TASKS.map((task) => task.id).sort());
    put(path.join(TMP, "crlf", "a.txt"), "one\r\ntwo\r\n");
    assert.deepEqual(filesIn(path.join(TMP, "crlf")), { "a.txt": "one\ntwo\n" });
    assert.match(suiteHashes().tasks, /^[0-9a-f]{12}$/);
  });

  it("runs two monthly reports concurrently plain and makes the second wait in the real queue", async () => {
    const task = TASKS.find((task) => task.batch);
    const dir = path.join(TMP, "batch");
    cpSync(FIXTURE, dir, { recursive: true });
    cpSync(solutionOf(task.id), dir, { recursive: true });
    // Exercise real workers and queue reservations without competing with the whole suite for five million rows.
    const deps = {
      computeFile: path.join(TMP, "queue.json"), pollMs: 50,
      lowerPriority: () => {},
      run: (file, args, options) => run(file, [...args, "--smoke"], options),
    };
    const opts = { settings: { watchMachine: false }, deps };
    const plain = await runBatch(task, "plain", dir, opts);
    assert.ok(plain.passed && plain.overlapMs > 0);
    const queued = await runBatch(task, "harness", dir, opts);
    assert.ok(queued.passed && queued.contended && queued.jobs.some((j) => j.waitedMs > 0));
    assert.equal(queued.overlapMs, 0);
  });

  it("distinguishes queue timeouts from incorrect reports", async () => {
    const task = TASKS.find((task) => task.batch);
    const start = Date.now();
    let clock = start;
    const deps = {
      computeFile: path.join(TMP, "busy-queue.json"),
      now: () => clock,
      sleep: async () => { clock += 30_000; },
      readMachine: async () => ({ atMs: clock, outside: { reports: 1 } }),
    };
    const settings = { kinds: { tests: { locks: ["reports"] } } };
    const result = await runBatch(task, "harness", TMP, { settings, deps });
    assert.equal(result.error, "compute-wait-timeout");
    assert.ok(clock - start > 10 * 60_000);
    assert.equal(result.passed, false);
  });

  it("excludes an execution timeout even after a worker got its turn", async () => {
    const task = TASKS.find((task) => task.batch);
    const opts = { timeoutMs: 1, settings: { watchMachine: false }, deps: { computeFile: path.join(TMP, "slow.json"), pollMs: 50 } };
    const result = await runBatch(task, "harness", FIXTURE, opts);
    assert.equal(result.error, "report-worker-timeout");
    assert.equal(result.passed, false);
  });

  it("retries an interrupted report worker but keeps a failed assertion", async () => {
    const task = TASKS.find((task) => task.batch);
    for (const code of [null, 1]) {
      const deps = { run: async () => ({ code, timedOut: false }) };
      const batch = await runBatch(task, "plain", TMP, { settings: {}, deps });
      assert.equal(batch.passed, false);
      assert.equal(batch.error, code === null ? "report-worker-interrupted" : null);
      const config = { tasks: [task], reps: 1 };
      const step = planOf(config, "codex").find((s) => s.side === "plain");
      const pending = remaining(config, "codex", [{ ...step, batch, error: batch.error }]);
      assert.equal(pending.some((s) => s.side === "plain"), code === null);
    }
  });
});

describe("bench workspace", () => {
  it("makes a repo, gives each run its own worktree, judges it and takes it away", async () => {
    const dir = path.join(TMP, "space");
    const repo = await prepareRepo(dir, { rules: true });
    assert.ok(!existsSync(path.join(repo, "AGENTS.md")));
    await prepareRepo(dir, { rules: true }); // a second benchmark uses it again
    const tree = await addWorktree(repo, "bench/x-1");
    const home = path.join(TMP, "home");
    const fleet = [{ rules: [{ id: "large", start: true, text: "x".repeat(5860) }], off: [] }];
    const crowded = session({ app: tree, home }, { id: "crowded", deps: { fleet } });
    await crowded.start();
    const contextOf = () => withHome(home, () => routedContext("crowded"));
    assert.deepEqual((await contextOf()).rules, [], "the first fixture rule is still waiting");
    await crowded.prompt("Check the CSV");
    assert.deepEqual((await contextOf()).rules, ["scope"]);
    for (const cli of ["codex", "claude"]) {
      const events = session({ app: tree, home }, { cli, id: cli, deps: { fleet: [] } });
      const texts = [await events.start(), await events.prompt(promptOf("report-last-day")), await events.edit("src/report.js")];
      const context = await withHome(home, () => routedContext(cli));
      assert.deepEqual(context.rules, ["scope", "money", "dates", "structure"]);
      assert.ok(context.ruleBytes > 0 && context.ruleBytes < context.allRuleBytes);
      assert.equal(context.contextBytes, Buffer.byteLength(texts.map((event) => event.text).join("")));
    }
    assert.equal((await judge("split-remainder", tree)).passed, false);
    cpSync(solutionOf("split-remainder"), tree, { recursive: true });
    assert.deepEqual(await judge("split-remainder", tree), { passed: true, failedChecks: [], ownTests: true, wroteTests: false });
    put(path.join(tree, "test", "extra.test.js"), 'throw new Error("broken");\n');
    const broken = await judge("split-remainder", tree);
    assert.deepEqual([broken.passed, broken.ownTests, broken.wroteTests], [false, false, true]);
    await removeWorktree(repo, tree);
    assert.equal(existsSync(tree), false);
  });

  it("refuses a work folder whose parents hold instructions for agents", () => {
    put(path.join(TMP, "ruled", "AGENTS.md"), "# Rules\n");
    assert.throws(() => checkWorkDir(path.join(TMP, "ruled", "work")), /AGENTS\.md/);
  });
});

describe("bench processes", () => {
  it("drops what a parent agent session set and keeps where the CLIs sign in", () => {
    const env = { PATH: "p", CLAUDECODE: "1", CLAUDE_EFFORT: "max", T3CODE_THREAD_ID: "th_1", CODEX_HOME: "h", CLAUDE_CONFIG_DIR: "c", GROKBOT_DISPATCHER_THREAD: "th_1", GROKBOT_DISPATCHER_HOME: "d" };
    assert.deepEqual(cleanEnv(env), { PATH: "p", CODEX_HOME: "h", CLAUDE_CONFIG_DIR: "c", GROKBOT_DISPATCHER_HOME: "d" });
  });

  it("finds a program the way each platform names it", () => {
    const only = (wanted) => (file) => file === wanted;
    assert.equal(findProgram("codex", { platform: "win32", env: { Path: "C:\\a;C:\\b c" }, exists: only("C:\\b c\\codex.cmd") }), "C:\\b c\\codex.cmd");
    assert.equal(findProgram("codex", { platform: "darwin", env: { PATH: "/a:/b" }, exists: only("/b/codex") }), "/b/codex");
    assert.equal(findProgram("codex", { platform: "darwin", env: { PATH: "/a" }, exists: () => false }), null);
  });

  it("runs a Windows .cmd through the shell, with plain arguments only", () => {
    assert.deepEqual(spawnPlan("C:\\b c\\codex.cmd", ["exec", "-"], "win32"), { file: '"C:\\b c\\codex.cmd" exec -', args: [], shell: true });
    assert.throws(() => spawnPlan("C:\\codex.cmd", ["a & b"], "win32"), /Can't pass/);
    assert.equal(spawnPlan("C:\\claude.exe", ["a & b"], "win32").shell, false);
  });

  it("stops a program at its timeout", async () => {
    const result = await run(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { timeoutMs: 300 });
    assert.equal(result.timedOut, true);
  });

  it("names failed tests and says why the command line was refused", async () => {
    assert.deepEqual(failedTests("TAP version 13\nok 1 - a\nnot ok 2 - b c\n  ---\n"), ["b c"]);
    const cli = (...args) => new Promise((resolve) => execFile(process.execPath, [path.join(BENCH, "run.mjs"), ...args], (error, stdout) => resolve({ code: error?.code ?? 0, ...JSON.parse(stdout) })));
    const [noLabel, badTask] = await Promise.all([cli(), cli("--label", "x", "--tasks", "nope", "--out", TMP)]);
    assert.deepEqual([noLabel.ok, noLabel.code], [false, 1]);
    assert.match(badTask.error, /No task nope/);
  });
});

describe("bench usage", () => {
  const claudeRow = (id, usage, extra = {}) => ({ type: "assistant", effort: "low", version: "1.0.0", message: { id, model: "claude-opus-5-6", usage }, ...extra });
  const usage = (input, write, read, output) => ({ input_tokens: input, cache_creation_input_tokens: write, cache_read_input_tokens: read, output_tokens: output });
  const total = (input, cached, output) => ({ type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output } } } });
  const meta = (id, parent) => ({ type: "session_meta", payload: { id, cli_version: "2.0.0", source: parent ? { subagent: { thread_spawn: { parent_thread_id: parent } } } : "exec" } });
  const turn = { type: "turn_context", payload: { model: "gpt-6.3-astra", effort: "medium" } };

  it("counts a Claude message once, by its last line", () => {
    const calls = claudeCalls([claudeRow("m1", usage(2, 100, 50, 1)), claudeRow("m1", usage(2, 100, 50, 30)), claudeRow("m2", usage(1, 0, 150, 5)), { type: "user" }]);
    assert.deepEqual(calls.map(({ input, cached, output }) => [input, cached, output]), [[152, 50, 30], [151, 150, 5]]);
  });

  it("takes Codex calls from the steps of its running total, a repeated total counted once", () => {
    const calls = codexCalls([meta("s1"), turn, total(100, 40, 10), total(100, 40, 10), total(250, 160, 15)]);
    assert.deepEqual(calls.map(({ input, cached, output, model }) => [input, cached, output, model]), [[100, 40, 10, "gpt-6.3-astra"], [150, 120, 5, "gpt-6.3-astra"]]);
  });

  it("adds up a run's sessions and their subagents, and gives nothing when a session's file is missing", () => {
    const homes = { claude: path.join(TMP, "claude"), codex: path.join(TMP, "codex") };
    put(path.join(homes.claude, "projects", "p", "s1.jsonl"), jsonl([claudeRow("m1", usage(2, 100, 50, 30))]));
    const helper = claudeRow("m2", usage(1, 9, 0, 5), { effort: "medium" });
    helper.message.model = "claude-haiku-5-5";
    put(path.join(homes.claude, "projects", "p", "s1", "subagents", "agent-a.jsonl"), jsonl([helper]));
    const day = path.join(homes.codex, "sessions", "2027", "01", "01");
    put(path.join(day, "rollout-1-c1.jsonl"), jsonl([meta("c1"), turn, total(100, 40, 10)]));
    put(path.join(day, "rollout-2-c2.jsonl"), jsonl([meta("c2", "c1"), turn, total(20, 0, 1)]));
    put(path.join(day, "rollout-3-c3.jsonl"), jsonl([meta("c3"), turn, total(999, 0, 1)]));
    const claude = usageOf([{ provider: "claude", id: "s1" }], 0, homes);
    assert.deepEqual(claude, { freshInput: 112, cachedInput: 50, output: 35, modelCalls: 2, startContext: 152, subagents: 1,
      models: ["claude-haiku-5-5", "claude-opus-5-6"], efforts: ["low", "medium"], cli: ["1.0.0"],
      root: { models: ["claude-opus-5-6"], efforts: ["low"], complete: true }, helpers: { models: ["claude-haiku-5-5"], efforts: ["medium"] } });
    const expected = { model: "claude-opus-5-6", effort: "low" };
    assert.equal(comparisonError(claude, expected), null);
    assert.equal(comparisonError(claude, { ...expected, effort: "medium" }), "model-or-effort-mismatch");
    assert.equal(comparisonError(null, expected), "unverified-model-or-effort");
    put(path.join(homes.claude, "projects", "p", "partial.jsonl"), jsonl([
      claudeRow("m1", usage(2, 0, 0, 1)), claudeRow("m2", usage(3, 0, 0, 2), { effort: undefined }),
    ]));
    const partial = usageOf([{ provider: "claude", id: "partial" }], 0, homes);
    assert.equal(comparisonError(partial, expected), "unverified-model-or-effort");
    const codex = usageOf([{ provider: "codex", id: "c1" }], 0, homes);
    assert.deepEqual([codex.freshInput, codex.cachedInput, codex.output, codex.subagents], [80, 40, 11, 1]);
    assert.equal(usageOf([{ provider: "claude", id: "s1" }, { provider: "codex", id: "gone" }], 0, homes), null);
    assert.equal(usageOf([], 0, homes), null);
  });

  it("applies the T3 home override only to the harness side", () => {
    const options = { homes: { codex: path.join(TMP, "instance") } };
    assert.deepEqual(transcriptHomes("harness", options), options.homes);
    assert.deepEqual(transcriptHomes("plain", options), {});
  });

  it("waits for a thread whose helper is still going", () => {
    assert.equal(isBusy({ runs: [{ status: "completed" }], subagents: [{ status: "running" }] }), true);
    assert.equal(isBusy({ runs: [{ status: "completed" }], subagents: [{ status: "completed" }] }), false);
  });
});

describe("bench report", () => {
  const config = { suite: { tasks: "t", rules: "r" }, reps: 3, tasks: [{ id: "one", parts: 1 }, { id: "many", parts: 3 }], comparisons: [{ provider: "claude", model: "m", effort: "low" }] };
  const used = (n) => ({ freshInput: n, cachedInput: n, output: n, modelCalls: n, startContext: n, subagents: 0, models: ["m"], efforts: ["low"], cli: ["1"] });
  const aRun = (task, side, rep, wallMs, extra = {}) => ({ provider: "claude", task, side, rep, at: "2027-01-01T00:00:00.000Z", passed: true, failedChecks: [], ownTests: true, wroteTests: false, error: null, wallMs, agentMs: wallMs, load: 1, usage: used(rep), ...extra });
  const runs = ["one", "many"].flatMap((task) => [1, 2, 3].flatMap((rep) => [aRun(task, "plain", rep, rep * 1000), aRun(task, "harness", rep, rep * 2000)]));
  const environment = { platform: "darwin", arch: "arm64", cores: 8, node: "v22", t3: "1", dispatcher: "abc", cli: {} };

  it("runs every case on both sides, each side first about as often", () => {
    const plan = planOf(config, "claude");
    assert.equal(new Set(plan.map((step) => `${step.task} ${step.side} ${step.rep}`)).size, 12);
    const first = plan.filter((_, i) => i % 2 === 0).map((step) => step.side);
    assert.equal(first.filter((side) => side === "plain").length, 3);
  });

  it("adds up each task's median", () => {
    const { groups } = summarize({ config, runs }).claude;
    assert.equal(groups.all.plain.sumOfMedians.wallMs, 4000);
    assert.equal(groups.all.harness.sumOfMedians.wallMs, 8000);
    assert.equal(groups.parts.plain.passed, 3);
    assert.equal(median([4, 1]), 2.5);
    assert.equal(median([null]), null);
  });

  it("replaces only infrastructure failures on resume, preserving agent failures and other slots", () => {
    const saved = structuredClone(runs);
    Object.assign(saved[0], { passed: false, error: "timeout" });
    Object.assign(saved[1], { passed: false, error: "no-routed-rules" });
    Object.assign(saved[2], { passed: false, error: "compute-wait-timeout", batch: { error: "compute-wait-timeout" } });
    saved[3].passed = false;
    assert.deepEqual(remaining(config, "claude", saved).map(({ side, rep }) => [side, rep]), [["harness", 1], ["plain", 2]]);
    const retried = withResult(withResult(saved, runs[1]), runs[2]);
    assert.equal(retried.length, saved.length);
    assert.deepEqual(remaining(config, "claude", retried), []);
    assert.equal(retried.filter((r) => !r.passed).length, 2);
  });

  it("counts a run that did not finish as not passed, keeps it out of the medians, and says so", () => {
    const lost = runs.map((run) => (run.task === "one" && run.side === "harness" && run.rep === 3 ? { ...run, passed: false, error: "timeout", wallMs: 600_000, usage: null } : run));
    const cell = summarize({ config, runs: lost }).claude.tasks.one.harness;
    assert.deepEqual([cell.runs, cell.passed, cell.median.wallMs], [3, 2, 3000]);
    assert.match(renderReport({ label: "x", config, environment, runs: lost }), /1 of 12 runs did not finish their turn \(timeout\)/);
  });

  it("renders results that are still coming in", () => {
    assert.match(renderReport({ label: "x", config, environment, runs: runs.slice(0, 1) }), /\| one \| harness \| 0\/0 \| – \|/);
  });

  it("reports actual injection, missing hooks, queue waits and time on each side of the turn", () => {
    const good = aRun("one", "harness", 1, 5000, {
      agentMs: 2000, beforeMs: 2300, afterMs: 700,
      context: { rules: ["dates"], ruleBytes: 42, allRuleBytes: 910, contextBytes: 70 },
      batch: { contended: true, ms: 3000, jobs: [{ waitedMs: 0 }, { waitedMs: 1200 }] },
    });
    const missed = { ...good, rep: 2, passed: false, context: { ...good.context, rules: [] }, error: "no-routed-rules", batch: null };
    const report = renderReport({ schema: 2, label: "x", config, environment, runs: [good, missed] });
    assert.match(report, /1\/2 harness runs.*42 of 910.*70 bytes.*2\.3 s.*0\.7 s.*1\/1 harness runs.*1\.2 s/);
    assert.match(report, /excluded \(no-routed-rules\)/);
    assert.doesNotMatch(report, /AGENTS\.md/);
    const unqueued = { ...good, rep: 2, passed: false, error: "queue-not-observed", batch: { contended: false, ms: 9999, jobs: [{ waitedMs: 0 }] } };
    const both = renderReport({ schema: 2, label: "x", config, environment, runs: [good, unqueued] });
    assert.match(both, /contended in 1\/2 harness runs.*3\.0 s queued.*1\.2 s/);
  });

  it("keeps every committed summary in step with its JSON", () => {
    const dir = path.join(ROOT, "bench", "results");
    const labels = readdirSync(dir).filter((file) => file.endsWith(".json"));
    assert.ok(labels.includes("before.json"));
    for (const file of labels) {
      const text = readFileSync(path.join(dir, file.replace(/json$/, "md")), "utf8").replaceAll("\r\n", "\n");
      assert.equal(text, renderReport(JSON.parse(readFileSync(path.join(dir, file), "utf8"))), file);
    }
  });
});
