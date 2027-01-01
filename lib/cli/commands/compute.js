import path from "node:path";
import { assertDiskSpace, buildJob, checkoutOf } from "../../compute/job.js";
import { kindsFor, queueConfig } from "../../compute/kinds.js";
import { machineFor, queueStatus } from "../../compute/queue.js";
import { runQueued } from "../../compute/run.js";
import { codedError } from "../../coded-error.js";
import { expandHome } from "../../paths.js";
import { cleanCheckout } from "../../repo/verify.js";
import { readPolicy } from "../../repo/verify-policy.js";
import { computeSettings } from "../../state/settings.js";
import { round1 } from "../../usage/numbers.js";
import { waitText } from "../wait-text.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `compute run [--kind <kind>] [--minutes <n>] [--label <text>] [--output <dir>]
            [--cpu <%>] [--ram <GB>] [--gpu <%>] [--disk <GB>] [--max-wait <min>]
            [--ignore-owner] [--dry-run] -- <command> [args...]
     Run a heavy command when this machine has room for it: short jobs pass long ones,
     one Unity editor at a time, --kind benchmark gets the machine to itself, GPU work
     waits while the owner is using it. Its output goes to stderr and its exit code is
     this command's. Kinds: unity, unity-build, render, gpu, docker, build, tests,
     install, benchmark, other (guessed from the command when left out).
     --minutes: how long it should take, until it has been measured. --output: the
     build folder it writes; one job at a time uses it. --max-wait: give up after that
     long; the same command run again within 15 min keeps its place.
compute status
     What runs and waits in this machine's queue and why, and how long jobs waited.
compute clean [--repo-path <path>] [--dry-run]
     Remove old build and log output the repository's verify.json lists (outputs).`;

/** Waiting longer than this by default means something is wrong (an editor left open for days). */
const MAX_WAIT_MIN = 240;

function number(values, name, { max, above = false }) {
  if (values[name] === undefined) return undefined;
  const n = Number(values[name]);
  if (!Number.isFinite(n) || n > max || (above ? n <= 0 : n < 0)) throw new Error(`Invalid --${name} "${values[name]}" (a number ${above ? "above 0" : "of 0 or more"}, at most ${max})`);
  return n;
}

const rounded = (job) => Math.round(job.estimateMs / 6_000) / 10;

function requestFrom({ positional, values, flags }) {
  const argv = positional.slice(2);
  if (!argv.length) throw new Error("compute run requires a command: compute run [flags] -- <command> [args...]");
  return {
    argv,
    cwd: process.cwd(),
    kind: values.kind,
    needs: { cpu: number(values, "cpu", { max: 100 }), gpu: number(values, "gpu", { max: 100 }), ramGb: number(values, "ram", { max: 4096 }), diskGb: number(values, "disk", { max: 100_000 }), minutes: number(values, "minutes", { max: 1440, above: true }) },
    label: values.label,
    output: values.output && expandHome(values.output),
    ignoreOwner: flags["ignore-owner"],
  };
}

/** Old output goes once the job that made new one has worked; never a reason for the job to count as failed. */
async function cleanAfter(cwd, deps) {
  const checkout = checkoutOf(cwd);
  if (!checkout?.linked) return {};
  try {
    const rules = readPolicy(checkout.root)?.outputs ?? [];
    const { removed } = rules.length ? await cleanCheckout(checkout.root, rules, {}, deps) : { removed: [] };
    return removed.length ? { cleaned: removed } : {};
  } catch (e) {
    return { warnings: [`Old output was not removed: ${e.message}`] };
  }
}

async function runJob(parsed, deps) {
  const settings = deps.settings ?? computeSettings();
  const request = requestFrom(parsed);
  const maxWait = number(parsed.values, "max-wait", { max: 7 * 1440 }) ?? MAX_WAIT_MIN;
  if (parsed.flags["dry-run"]) {
    const job = buildJob(request, settings, deps);
    assertDiskSpace(job, deps);
    const { kind, label, cpu, ramGb, gpu, diskGb, locks, exclusive, measured, coldProject } = job;
    return { ok: true, dryRun: true, job: { kind, label, cpu, ramGb, gpu, diskGb, locks, exclusive, expectedMinutes: rounded(job), measured, ...(coldProject ? { coldProject } : {}) } };
  }
  const say = (text) => (deps.stderr ?? process.stderr).write(text);
  const { job, result, waitedMs, ranMs, nested, disturbedBy } = await runQueued(
    request,
    {
      settings,
      maxWaitMs: maxWait * 60_000,
      // The command's own output goes to stderr: stdout is this command's one JSON object.
      stdio: ["inherit", 2, 2],
      onWait: (w) => say(waitText(w)),
      onStart: (j) => j.coldProject && say(`compute queue: ${j.coldProject} has no imported Library, so Unity imports everything first. A worktree that has one is much faster.\n`),
    },
    deps,
  );
  return {
    ok: result.ok,
    ...(result.ok ? {} : { code: "compute-command-failed", error: result.signal ? `The command was stopped (${result.signal})` : `The command exited ${result.exitCode}` }),
    exitCode: result.exitCode,
    ...(result.signal ? { signal: result.signal } : {}),
    kind: job.kind,
    waitedSeconds: Math.round(waitedMs / 1000),
    ranSeconds: Math.round(ranMs / 1000),
    ...(nested ? { nested } : {}),
    ...(disturbedBy ? { disturbedBy } : {}),
    ...(result.ok ? await cleanAfter(request.cwd, deps) : {}),
  };
}

async function status(deps) {
  const settings = deps.settings ?? computeSettings();
  const config = queueConfig(settings);
  const machine = await machineFor(config, deps);
  const gb = (n) => (Number.isFinite(n) ? round1(n) : null);
  return {
    ok: true,
    enabled: config.enabled,
    ...queueStatus({ machine, config }, deps),
    machine: machine && {
      cpuPercent: gb(machine.cpuPercent),
      ramFreeGb: gb(machine.ramFreeGb),
      ramTotalGb: gb(machine.ramTotalGb),
      gpuPercent: gb(machine.gpuPercent),
      ownerIdleMinutes: Number.isFinite(machine.ownerIdleMs) ? Math.floor(machine.ownerIdleMs / 60_000) : null,
    },
    limits: config.limits,
    kinds: kindsFor(settings),
  };
}

async function clean({ values, flags }, deps) {
  const checkout = checkoutOf(path.resolve(expandHome(values["repo-path"] ?? process.cwd())));
  if (!checkout) throw new Error("compute clean needs a checkout: run it in one, or pass --repo-path <path>");
  const rules = readPolicy(checkout.root)?.outputs ?? [];
  if (!rules.length) return { ok: true, removed: [], kept: [], skipped: "this repository's .grokbot-dispatcher/verify.json lists no outputs" };
  return { ok: true, ...(flags["dry-run"] ? { dryRun: true } : {}), ...(await cleanCheckout(checkout.root, rules, { dryRun: flags["dry-run"] }, deps)) };
}

/** `compute run | status | clean`: this device's queue for heavy jobs (lib/compute/queue.js). */
export async function run(parsed, _cmd, deps = {}) {
  const sub = parsed.positional[1];
  if (sub === "run") return runJob(parsed, deps);
  if (sub === "status") return status(deps);
  if (sub === "clean") return clean(parsed, deps);
  throw codedError('compute requires a subcommand: "run", "status" or "clean"');
}
