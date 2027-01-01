/**
 * How long a short job waits behind long ones, measured: the same hour of heavy jobs (TRACE) is replayed under three
 * rules at once, with real processes, one trace minute taking one second.
 *   together   everything starts when it is asked for (no queue)
 *   in-turn    one heavy job at a time, first come, first served (the rule threads keep by hand)
 *   queue      `compute run`, this repo's queue, through its real CLI
 * The jobs only sleep, so the three don't disturb each other, and each gets a data folder of its own: nothing of the
 * device's own queue is read or changed. Prints one JSON object; a table for people goes to stderr.
 *
 *   node scripts/compute-replay.mjs
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { KINDS } from "../lib/compute/kinds.js";

const BIN = fileURLToPath(new URL("../bin/grokbot-dispatcher.mjs", import.meta.url));
const MINUTE_MS = 1_000;
const SHORT_MINUTES = 5;

/** `at` and `minutes` in trace minutes; the lengths are what such jobs commonly take. */
const TRACE = [
  { name: "player build", kind: "unity-build", at: 0, minutes: 20 },
  { name: "GPU bake", kind: "render", at: 1, minutes: 12 },
  { name: "targeted tests A", kind: "tests", at: 2, minutes: 1 },
  { name: "package install", kind: "install", at: 4, minutes: 1 },
  { name: "timed benchmark", kind: "benchmark", at: 6, minutes: 5 },
  { name: "editor tests", kind: "unity", at: 8, minutes: 6 },
  { name: "targeted tests B", kind: "tests", at: 10, minutes: 2 },
  { name: "typecheck", kind: "build", at: 14, minutes: 1 },
  { name: "full suite", kind: "tests", at: 18, minutes: 10 },
];

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isShort = (job) => job.minutes <= SHORT_MINUTES && job.kind !== "benchmark";

/** The job itself: a process that prints when it starts and when it ends, and sleeps in between. */
const SLEEPER = "const t=()=>console.error('@'+Date.now());t();setTimeout(t,Number(process.argv[1]))";

/** Run a job's command to its end; its own start and end times as it printed them. */
function runJob(file, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { env: { ...process.env, ...env }, stdio: ["ignore", "ignore", "pipe"] });
    let text = "";
    child.stderr.on("data", (d) => (text += d));
    child.on("error", reject);
    child.on("close", (code) => {
      const times = [...text.matchAll(/^@(\d+)$/gm)].map((m) => Number(m[1]));
      if (code !== 0 || times.length !== 2) reject(new Error(`A replayed job failed (exit ${code}): ${text}`));
      else resolve({ startMs: times[0], endMs: times[1], why: [...text.matchAll(/^compute queue: waiting, \d+ of \d+: (.+)$/gm)].map((m) => m[1]) });
    });
  });
}

const sleeper = (job) => ["-e", SLEEPER, String(job.minutes * MINUTE_MS)];

/** The three rules: each starts a job its own way, given when it arrived. */
const RULES = {
  together: () => (job) => runJob(process.execPath, sleeper(job)),
  "in-turn": () => {
    let last = Promise.resolve();
    return (job) => (last = last.then(() => runJob(process.execPath, sleeper(job))));
  },
  queue: (home) => {
    mkdirSync(home, { recursive: true });
    // The trace's minutes are seconds here, and what else this machine is doing now is not part of the trace.
    writeFileSync(path.join(home, "settings.json"), JSON.stringify({ compute: { shortMinutes: (SHORT_MINUTES * MINUTE_MS) / 60_000, watchMachine: false } }));
    const env = { GROKBOT_DISPATCHER_HOME: home, GROKBOT_DISPATCHER_COMPUTE_JOB: "" };
    return (job) => runJob(process.execPath, [BIN, "compute", "run", "--kind", job.kind, "--minutes", String((job.minutes * MINUTE_MS) / 60_000), "--ram", "0", "--disk", "0", "--label", job.name, "--", process.execPath, ...sleeper(job)], env);
  },
};

async function replay(start) {
  const from = Date.now();
  return Promise.all(
    TRACE.map(async (job) => {
      await wait(job.at * MINUTE_MS);
      const askedMs = Date.now();
      const { startMs, endMs, why } = await start(job);
      const minutes = (ms) => Math.round((ms / MINUTE_MS) * 10) / 10;
      return { ...job, short: isShort(job), waited: minutes(startMs - askedMs), started: minutes(startMs - from), ended: minutes(endMs - from), ...(why.length ? { waitedFor: why } : {}) };
    }),
  );
}

/** Pairs that ran at the same time and shouldn't have: a benchmark with anything, two editors, more than the whole GPU. */
function collisions(jobs) {
  const clash = (a, b) =>
    a.kind === "benchmark" || b.kind === "benchmark" ? "benchmark not alone" : KINDS[a.kind].locks.some((l) => KINDS[b.kind].locks.includes(l)) && a.kind.startsWith("unity") ? "two Unity editors" : KINDS[a.kind].gpu && KINDS[b.kind].gpu && KINDS[a.kind].gpu + KINDS[b.kind].gpu > 100 ? "GPU shared" : null;
  return jobs.flatMap((a, i) => jobs.slice(i + 1).flatMap((b) => (a.started < b.ended && b.started < a.ended && clash(a, b) ? [`${clash(a, b)}: ${a.name} + ${b.name}`] : [])));
}

function summary(jobs) {
  const waits = jobs.filter((j) => j.short).map((j) => j.waited).sort((a, b) => a - b);
  return {
    shortWaitMinutes: { mean: Math.round((waits.reduce((a, b) => a + b, 0) / waits.length) * 10) / 10, longest: waits.at(-1) },
    allDoneMinutes: Math.max(...jobs.map((j) => j.ended)),
    collisions: collisions(jobs),
    jobs,
  };
}

const home = mkdtempSync(path.join(tmpdir(), "gd-replay-"));
try {
  const names = Object.keys(RULES);
  const results = await Promise.all(names.map((name) => replay(RULES[name](path.join(home, name)))));
  const rules = Object.fromEntries(names.map((name, i) => [name, summary(results[i])]));
  const row = (cells) => `| ${cells.join(" | ")} |\n`;
  process.stderr.write(row(["Rule", "Short jobs waited (mean)", "Longest", "Collisions", "All done after"]) + row(["---", "---:", "---:", "---:", "---:"]));
  for (const [name, r] of Object.entries(rules)) process.stderr.write(row([name, `${r.shortWaitMinutes.mean} min`, `${r.shortWaitMinutes.longest} min`, r.collisions.length, `${r.allDoneMinutes} min`]));
  process.stdout.write(`${JSON.stringify({ ok: true, traceMinuteMs: MINUTE_MS, rules })}\n`);
} finally {
  rmSync(home, { recursive: true, force: true });
}
