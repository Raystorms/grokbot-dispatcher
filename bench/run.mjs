#!/usr/bin/env node
/** The harness benchmark (bench/README.md): `npm run bench -- --label <name>`. */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { arch, availableParallelism, loadavg, platform, tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { readJsonSafe, writeJsonAtomic } from "../lib/json-store.js";
import { t3UserdataDir } from "../lib/paths.js";
import { judge } from "./lib/check.mjs";
import { runBatch } from "./lib/batch.mjs";
import { checkLaunch, ensureProject, runHarness, settle } from "./lib/harness.mjs";
import { checkPlain, runPlain } from "./lib/plain.mjs";
import { must } from "./lib/proc.mjs";
import { SIDES, renderReport } from "./lib/report.mjs";
import { BENCH, TASKS, promptOf, suiteHashes } from "./lib/suite.mjs";
import { comparisonError, usageOf } from "./lib/usage.mjs";
import { addWorktree, checkWorkDir, prepareRepo, removeWorktree } from "./lib/workspace.mjs";

const HELP = `npm run bench -- --label <name> [options]

  --label <name>       names the results: <out>/<name>.json and <name>.md
  --resume             retry missing runs and infrastructure errors under that label
  --reps <n>           runs of each task on each side (3)
  --tasks <a,b>        only these tasks (${TASKS.map((task) => task.id).join(", ")})
  --providers <a,b>    claude, codex (both)
  --claude <model:effort>, --codex <model:effort>
                       what both sides of a comparison run (claude-opus-5-6:low, gpt-6.3-astra:medium)
  --claude-instance <id>, --codex-instance <id>
                       T3's provider instances (claudeAgent, codex)
  --codex-home <dir>   where the T3 Codex instance keeps its sessions, if not ~/.codex
  --timeout <sec>      per run (600)
  --work-dir <dir>     where the throwaway repos go (harness-bench in the temp folder)
  --out <dir>          where the results go (bench/results)
  --dry-run            check the setup and launch nothing
  --report             only write the label's summary again from its JSON`;

const OPTIONS = {
  label: { type: "string" }, resume: { type: "boolean" }, reps: { type: "string", default: "3" }, tasks: { type: "string" },
  providers: { type: "string", default: "claude,codex" }, claude: { type: "string", default: "claude-opus-5-6:low" }, codex: { type: "string", default: "gpt-6.3-astra:medium" },
  "claude-instance": { type: "string", default: "claudeAgent" }, "codex-instance": { type: "string", default: "codex" }, "codex-home": { type: "string" },
  timeout: { type: "string", default: "600" }, "work-dir": { type: "string", default: path.join(tmpdir(), "harness-bench") }, out: { type: "string", default: path.join(BENCH, "results") },
  "dry-run": { type: "boolean" }, report: { type: "boolean" }, help: { type: "boolean" },
};

const say = (text) => process.stderr.write(`${text}\n`);
const print = (result) => process.stdout.write(`${JSON.stringify(result)}\n`);

function wholeNumber(name, raw) {
  if (!/^[1-9]\d*$/.test(raw)) throw new Error(`--${name} takes a whole number above 0`);
  return Number(raw);
}

/** The run's settings from the command line, kept in the results so `--resume` can't mix two. */
function configOf(values) {
  const wanted = values.tasks?.split(",") ?? TASKS.map((task) => task.id);
  const unknown = wanted.filter((id) => !TASKS.some((task) => task.id === id));
  if (unknown.length) throw new Error(`No task ${unknown.join(", ")}: there are ${TASKS.map((task) => task.id).join(", ")}`);
  const comparisons = values.providers.split(",").map((provider) => {
    if (!["claude", "codex"].includes(provider)) throw new Error(`--providers takes claude and codex, not ${provider}`);
    const [model, effort] = values[provider].split(":");
    if (!model || !effort) throw new Error(`--${provider} takes <model>:<effort>`);
    return { provider, model, effort };
  });
  return { suite: suiteHashes(), reps: wholeNumber("reps", values.reps), tasks: TASKS.filter((task) => wanted.includes(task.id)), comparisons };
}

const isSame = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Every run of one comparison in order: each round does every task, and the side that goes first changes each time. */
export const planOf = (config, provider) =>
  Array.from({ length: config.reps }, (_, i) => i + 1).flatMap((rep) =>
    config.tasks.flatMap(({ id }, at) => ((rep + at) % 2 ? SIDES : [...SIDES].reverse()).map((side) => ({ provider, task: id, side, rep }))),
  );

const sameStep = (run, step) => ["provider", "task", "side", "rep"].every((key) => run[key] === step[key]);

// Keep wrong answers and agent timeouts. Replace a setup failure only once its retry ends.
const RETRY = new Set(["launch-failed", "held-for-usage", "no-routed-rules", "unverified-model-or-effort", "model-or-effort-mismatch"]);
export const remaining = (config, provider, runs) => planOf(config, provider).filter((step) =>
  !runs.some((r) => sameStep(r, step) && !r.batch?.error && !RETRY.has(r.error)));
export const withResult = (runs, run) => [...runs.filter((r) => !sameStep(r, run)), run];

export const transcriptHomes = (side, options) => side === "harness" ? options.homes : {};

/** One run: the work done by its side, then judged, its tokens counted, and its thread and worktree put away. */
async function runStep(step, { comparison, repos, options, stamp }) {
  const since = Date.now();
  const load = platform() === "win32" ? null : Number(loadavg()[0].toFixed(1));
  const branch = `bench/${stamp}-${step.task}-${step.rep}`;
  const common = { ...comparison, prompt: promptOf(step.task), timeoutMs: options.timeoutMs };
  let result;
  if (step.side === "plain") {
    const dir = await addWorktree(repos.plain, branch);
    result = { dir, ...(await runPlain({ ...common, dir })) };
  } else {
    result = await runHarness({ ...common, instance: options.instances[step.provider], repo: repos.harness, branch });
  }
  const { context, beforeMs, afterMs } = result;
  const wallMs = (result.ended ?? Date.now()) - since;
  const batch = result.dir && !result.error ? await runBatch(TASKS.find((task) => task.id === step.task), step.side, result.dir) : null;
  const verdict = result.dir ? await judge(step.task, result.dir) : { passed: false, failedChecks: [], ownTests: false, wroteTests: false };
  const usage = usageOf(result.sessions, since, transcriptHomes(step.side, options));
  result.error ??= batch?.error ?? comparisonError(usage, comparison);
  if (result.threadId) await settle(result.threadId);
  if (result.dir) await removeWorktree(repos[step.side], result.dir);
  if (batch && !batch.passed && !batch.error) verdict.failedChecks.push("report batch");
  return { ...step, at: new Date(since).toISOString(), ...verdict, passed: verdict.passed && !result.error && !verdict.failedChecks.length,
    error: result.error, wallMs, agentMs: result.agentMs ?? null, beforeMs, afterMs, context, batch, load, usage };
}

async function environmentOf() {
  const t3 = readJsonSafe(path.join(t3UserdataDir(), "server-runtime.json"));
  const commit = (await must("git", ["rev-parse", "--short=12", "HEAD"], { cwd: BENCH })).trim();
  return { platform: platform(), arch: arch(), cores: availableParallelism(), node: process.version, t3: t3?.serverVersion ?? "unknown", dispatcher: commit, cli: {} };
}

/** Each side's CLI versions, from what its runs recorded. */
const cliVersions = (runs) =>
  Object.fromEntries([...new Set(runs.map((run) => run.provider))].sort().map((provider) => [
    provider,
    Object.fromEntries(SIDES.map((side) => [side, [...new Set(runs.filter((run) => run.provider === provider && run.side === side).flatMap((run) => run.usage?.cli ?? []))].sort()])),
  ]));

/** The repos of each comparison, and what stands in the way of running it. */
async function prepare(config, options) {
  const problems = [];
  const repos = {};
  for (const comparison of config.comparisons) {
    const { provider } = comparison;
    const dir = (side) => path.join(options.workDir, provider, side);
    repos[provider] = { plain: await prepareRepo(dir("plain"), { rules: false }), harness: await prepareRepo(dir("harness"), { rules: true }) };
    await ensureProject(repos[provider].harness, `harness-bench ${provider}`);
    const launch = { ...comparison, instance: options.instances[provider], repo: repos[provider].harness, branch: "bench/dry-run", prompt: promptOf(config.tasks[0].id), timeoutMs: options.timeoutMs };
    const checked = await checkLaunch(launch);
    if (checked.model) comparison.model = checked.model;
    problems.push(...checked.problems, ...(await checkPlain(comparison)));
  }
  return { problems, repos };
}

/** Runs in a row that may fail to finish before a comparison is given up, so a broken sign-in isn't tried thirty times. */
const MAX_LOST = 3;

async function main(argv) {
  const { values } = parseArgs({ args: argv, options: OPTIONS });
  if (values.help) return say(HELP);
  if (!values.label || !/^[\w.-]+$/.test(values.label)) throw new Error("--label <name> is needed (letters, digits, . _ and -)");
  const files = { json: path.join(values.out, `${values.label}.json`), md: path.join(values.out, `${values.label}.md`) };
  const old = readJsonSafe(files.json);
  if (values.report) {
    if (!old) throw new Error(`No results at ${files.json}`);
    writeFileSync(files.md, renderReport(old));
    return print({ ok: true, ...files });
  }
  const config = configOf(values);
  if (existsSync(files.json) && !values.resume) throw new Error(`There are results labelled ${values.label}: give another --label, or --resume to go on with them`);
  const options = {
    timeoutMs: wholeNumber("timeout", values.timeout) * 1000,
    instances: { claude: values["claude-instance"], codex: values["codex-instance"] },
    homes: { codex: values["codex-home"] },
    workDir: checkWorkDir(path.resolve(values["work-dir"])),
  };
  const { problems, repos } = await prepare(config, options);
  if (problems.length) throw new Error(problems.join("; "));
  if (old && !isSame(old.config, config)) throw new Error(`The ${values.label} results were made with other settings, tasks or rules: give another --label`);
  const results = old ?? { schema: 2, label: values.label, config, environment: await environmentOf(), runs: [] };
  const plan = Object.fromEntries(config.comparisons.map(({ provider }) => [provider, remaining(config, provider, results.runs)]));
  if (values["dry-run"]) return print({ ok: true, dryRun: true, runs: Object.values(plan).flat().length, workDir: options.workDir });

  mkdirSync(values.out, { recursive: true });
  const stamp = Date.now().toString(36);
  const save = () => {
    results.environment.cli = cliVersions(results.runs);
    writeJsonAtomic(files.json, results, { pretty: true });
    writeFileSync(files.md, renderReport(results));
  };
  const lane = async (comparison) => {
    let lost = 0;
    for (const step of plan[comparison.provider]) {
      const run = await runStep(step, { comparison, repos: repos[comparison.provider], options, stamp });
      results.runs = withResult(results.runs, run);
      save();
      say(`${step.provider} ${step.task} #${step.rep} ${step.side}: ${run.passed ? "passed" : `FAILED (${run.error ?? (run.failedChecks.join("; ") || "the repo's own tests")})`} in ${(run.wallMs / 1000).toFixed(1)} s`);
      lost = run.error ? lost + 1 : 0;
      if (lost === MAX_LOST) throw new Error(`${step.provider}: ${MAX_LOST} runs in a row were excluded (${run.error}); fix that, then go on with --resume`);
    }
  };
  const ended = await Promise.allSettled(config.comparisons.map(lane));
  const failures = ended.filter((end) => end.status === "rejected").map((end) => end.reason.message);
  if (failures.length) throw new Error(failures.join("; "));
  print({ ok: true, runs: results.runs.length, passed: results.runs.filter((run) => run.passed).length, ...files });
}

if (import.meta.main ?? process.argv[1] === import.meta.filename) {
  main(process.argv.slice(2)).catch((error) => {
    print({ ok: false, error: error.message });
    process.exitCode = 1;
  });
}
