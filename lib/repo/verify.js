/**
 * `verify`: a repository's own verification policy (lib/repo/verify-policy.js) run on a checkout. Plain `verify` runs
 * the checks the changed files call for; `--full` the full suite, when this is where the repository runs it. Each
 * check goes through the device's compute queue, and one that already passed on exactly this code isn't run again, so a
 * full suite runs once on the final commit however often it is asked for. The gate (lib/repo/gate.js) uses the same.
 */
import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync } from "node:fs";
import path from "node:path";
import { codedError } from "../coded-error.js";
import { checkoutOf } from "../compute/job.js";
import { cleanOutputs } from "../compute/outputs.js";
import { jobsRunningIn } from "../compute/queue.js";
import { runQueued } from "../compute/run.js";
import { normalizePathForCompare } from "../fs-paths.js";
import { verifyLogsDir } from "../paths.js";
import { redactStrict } from "../redact.js";
import { recordedPass, recordPass } from "../state/verify-store.js";
import { branchOf, changedFiles, checkoutRoot, commitOf, git, gitYes } from "./git.js";
import { runProcess } from "./run.js";
import { testCounts } from "./test-counts.js";
import { FILES_ARG, fullRunsHere, parsePolicy, POLICY_PATH, readPolicy, targetedChecks } from "./verify-policy.js";

/** A check that says no limit of its own is stopped after this long. */
const CHECK_TIMEOUT_MIN = 120;
/** Characters of file names one command line gets; more files are given in several runs (cmd.exe takes 8191 in all). */
const FILES_PER_RUN_CHARS = 6_000;
/** What is kept of a failed check's output in the JSON; the whole of it is in its log file. */
const TAIL_LINES = 30;
const TAIL_MAX = 4_000;
const LOG_READ_MAX = 256 * 1024;

const lines = (text) => text.split(/\r?\n/).filter(Boolean);
const nulSeparated = (text) => text.split("\0").filter(Boolean);

/** The checkout being verified: where, its commit, the content of that commit (`tree`), its branch, and whether nothing in it is changed. */
export async function checkoutState(dir, deps = {}) {
  const root = await checkoutRoot(dir, deps);
  const commit = await commitOf("HEAD", root, deps);
  if (!commit) throw codedError(`${root} has no commit to verify yet`, "verify-no-commit");
  const [tree, branch, changes] = await Promise.all([git(["rev-parse", "HEAD^{tree}"], root, deps), branchOf(root, deps), changedFiles(root, deps)]);
  return { root, commit, tree: tree.trim(), branch, clean: changes.length === 0 };
}

/** `base` as a commit-ish here: origin's copy of a branch before the local one. Without one, origin's default branch. */
async function baseRef(base, root, deps) {
  const named = base ? [`origin/${base}`, base] : [];
  const head = base ? null : await (deps.run ?? runProcess)("git", ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], { cwd: root });
  for (const ref of base ? named : [head?.code === 0 ? head.stdout.trim() : null, "origin/main", "origin/master", "main", "master"]) if (ref && (await commitOf(ref, root, deps))) return ref;
  throw codedError(base ? `There is no branch ${base} to compare with in ${root}` : `No base branch found in ${root}`, "verify-no-base", { hint: "Name the branch the work goes into: --base <branch>, or base in the policy." });
}

/** What the work changed since it left `base`, committed or not, as paths from the root (deleted ones too). */
async function changedSince(base, root, deps) {
  const from = (await git(["merge-base", base, "HEAD"], root, deps)).trim();
  const [tracked, untracked] = await Promise.all([
    git(["diff", "--name-only", "--no-renames", "-z", from], root, deps),
    git(["ls-files", "--others", "--exclude-standard", "-z"], root, deps),
  ]);
  return [...new Set([...nulSeparated(tracked), ...nulSeparated(untracked)])].sort();
}

/** A check's command lines: the files it was chosen for put in place of `{files}`, over several runs when they are many. */
export function commandsFor(check, files) {
  if (!check.run.includes(FILES_ARG)) return [check.run];
  const groups = [];
  let size = Infinity;
  for (const file of files) {
    if (size + file.length + 3 > FILES_PER_RUN_CHARS) {
      groups.push([]);
      size = 0;
    }
    // A name that starts with a dash would read as an option.
    groups.at(-1).push(file.startsWith("-") ? `./${file}` : file);
    size += file.length + 3;
  }
  return groups.map((group) => check.run.flatMap((w) => (w === FILES_ARG ? group : [w])));
}

const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const passKey = (state, check, commands) => digest([normalizePathForCompare(checkoutOf(state.root)?.shared ?? state.root), check.name, check.cwd ?? "", commands, state.tree]).slice(0, 32);

function logFileFor(state, check, deps) {
  const dir = deps.logsDir ?? verifyLogsDir();
  mkdirSync(dir, { recursive: true });
  return path.join(dir, `${path.basename(state.root)}-${digest(state.root).slice(0, 8)}-${check.name}.log`);
}

/** The last LOG_READ_MAX bytes of a log (a build can write far more). */
function endOfLog(file) {
  const fd = openSync(file, "r");
  try {
    const { size } = fstatSync(fd);
    const bytes = Buffer.alloc(Math.min(size, LOG_READ_MAX));
    return bytes.toString("utf8", 0, readSync(fd, bytes, 0, bytes.length, size - bytes.length));
  } finally {
    closeSync(fd);
  }
}

/** Strictly redacted: a tool that prints the remote it talks to may print the credential in its URL. */
const endOf = (text) => redactStrict(lines(text).slice(-TAIL_LINES).join("\n")).slice(-TAIL_MAX);

/** Run one check's commands, one after the other until one fails; its output goes to its log file. */
async function runCheck(check, commands, state, opts, deps) {
  const log = logFileFor(state, check, deps);
  const out = { waitedMs: 0, ranMs: 0 };
  const fd = openSync(log, "w", 0o600);
  let result;
  try {
    for (const argv of commands) {
      const turn = await runQueued(
        { argv, cwd: path.resolve(state.root, check.cwd ?? "."), kind: check.kind, needs: check.needs, name: `verify ${check.name}`, output: check.output && path.resolve(state.root, check.output), ignoreOwner: opts.ignoreOwner },
        { settings: opts.settings, maxWaitMs: opts.maxWaitMs, timeoutMs: (check.timeoutMinutes ?? CHECK_TIMEOUT_MIN) * 60_000, stdio: ["ignore", fd, fd], onWait: (w) => opts.onWait?.(check.name, w), onStart: () => opts.onStart?.(check.name) },
        deps,
      );
      out.waitedMs += turn.waitedMs;
      out.ranMs += turn.ranMs;
      result = turn.result;
      if (!result.ok) break;
    }
  } finally {
    closeSync(fd);
  }
  const text = endOfLog(log);
  const counts = testCounts(text);
  const failed = !result.ok || counts?.fail > 0;
  return { status: failed ? "fail" : "pass", ...out, ...(counts ? { counts } : {}), log, ...(failed ? { exitCode: result.exitCode, ...(result.timedOut ? { timedOut: true } : {}), tail: endOf(text) } : {}) };
}

/**
 * Run checks in order, each once: one that passed on exactly this code before is reported as it was (`reused`).
 * @param {{ check: object, files: string[] }[]} picks
 * @param {object} state from checkoutState
 * @param {{ force?: boolean, settings?: object, maxWaitMs?: number, ignoreOwner?: boolean, onWait?: Function, onStart?: Function }} opts
 * @returns {Promise<object[]>} `{ name, status: "pass" | "fail" | "skip", reused?, counts?, waitedMs, ranMs, log?, tail? }`
 */
export async function runChecks(picks, state, opts, deps = {}) {
  const results = [];
  for (const { check, files } of picks) {
    const there = files.filter((f) => existsSync(path.join(state.root, f)));
    const commands = commandsFor(check, there);
    if (!commands.length) {
      results.push({ name: check.name, status: "skip", why: "every file it would check was deleted" });
      continue;
    }
    const key = state.clean ? passKey(state, check, commands) : null;
    const before = key && !opts.force ? recordedPass(key, deps) : null;
    if (before) {
      results.push({ name: check.name, status: "pass", reused: true, commit: before.commit, at: new Date(before.atMs).toISOString(), ranMs: before.ms, ...(before.counts ? { counts: before.counts } : {}) });
      continue;
    }
    const r = await runCheck(check, commands, state, opts, deps);
    // Kept only when the code it ran on is still what is checked out.
    if (key && r.status === "pass" && (await commitOf("HEAD", state.root, deps)) === state.commit) {
      recordPass(key, { commit: state.commit, atMs: (deps.now ?? Date.now)(), ms: r.ranMs, ...(r.counts ? { counts: r.counts } : {}) }, deps);
    }
    results.push({ name: check.name, ...r });
  }
  return results;
}

/** Which of `relPaths` in the checkout git ignores and tracks nothing in: what cleanOutputs may remove. */
export async function disposableIn(root, relPaths, deps = {}) {
  const ignored = await (deps.run ?? runProcess)("git", ["-c", "core.quotePath=false", "check-ignore", "--", ...relPaths], { cwd: root });
  const names = new Set(ignored.code === 0 ? lines(ignored.stdout) : []);
  const tracked = nulSeparated(await git(["ls-files", "-z", "--", ...relPaths], root, deps));
  return new Set(relPaths.filter((p) => names.has(p) && !tracked.some((t) => t === p || t.startsWith(`${p}/`))));
}

/** Remove the checkout's old output by its policy's `outputs` (lib/compute/outputs.js); nothing while a queued job runs there. */
export async function cleanCheckout(root, rules, { dryRun = false } = {}, deps = {}) {
  const busy = jobsRunningIn(root, deps);
  if (busy.length && !dryRun) return { removed: [], kept: [], skipped: `a job is running there: ${busy[0].label}` };
  return cleanOutputs({ root, rules, dryRun }, { disposable: (paths) => disposableIn(root, paths, deps) });
}

/** The policy a branch has on origin, or null when it has none. Read from there, so the work being judged can't change it. */
export async function policyOnOrigin(branch, root, deps = {}) {
  const ref = `origin/${branch}:${POLICY_PATH}`;
  if (!(await gitYes(["cat-file", "-e", `origin/${branch}^{commit}`], root, deps).catch(() => false))) return null;
  const r = await (deps.run ?? runProcess)("git", ["show", ref], { cwd: root });
  return r.code === 0 ? parsePolicy(r.stdout, ref) : null;
}

const everyFile = (names, policy) => names.map((name) => ({ check: policy.checks.get(name), files: [] }));

/** What `policy` asks for here: the targeted checks for the changes, or the full suite (`deferred`: it runs elsewhere). */
export async function planFor(policy, state, { full, into = null, force = false }, deps = {}) {
  if (full) {
    const here = fullRunsHere(policy, { branch: state.branch, into });
    if (!here.runs && !(force && policy.full)) return { mode: "full", picks: [], deferred: here.why };
    return { mode: "full", picks: everyFile(policy.full.checks, policy) };
  }
  const base = await baseRef(into ?? policy.base, state.root, deps);
  const changed = await changedSince(base, state.root, deps);
  return { mode: "targeted", base, changed, picks: targetedChecks(policy, changed) };
}

const describeCounts = (c) => (c.counts ? ` (${c.counts.pass}/${c.counts.tests} passed${c.counts.fail ? `, ${c.counts.fail} failed` : ""})` : "");

function summaryOf({ mode, deferred, commit, clean, checks }) {
  const at = `${commit.slice(0, 12)}${clean ? "" : " with uncommitted changes"}`;
  if (deferred) return `Full suite not run at ${at}: ${deferred}`;
  if (!checks.length) return `Nothing to check at ${at}: no check is listed for these changes`;
  const failed = checks.filter((c) => c.status === "fail");
  const said = checks.map((c) => `${c.name} ${c.reused ? "already passed" : c.status}${describeCounts(c)}`).join(", ");
  return `${mode === "full" ? "Full suite" : "Targeted checks"} ${failed.length ? "failed" : "passed"} at ${at}: ${said}`;
}

/**
 * @param {{ repoPath: string, full?: boolean, into?: string | null, force?: boolean, dryRun?: boolean }} what `into`: the
 *   branch the work goes into (default: the policy's base); `force`: run what would be reused or runs elsewhere
 * @param {object} opts what runChecks takes
 * @returns {Promise<object>} `ok` (nothing failed), `mode`, `commit`, `clean`, `checks`, `summary`, … (`verify` in docs/reference.md)
 */
export async function verify({ repoPath, full = false, into = null, force = false, dryRun = false }, opts = {}, deps = {}) {
  const state = await checkoutState(repoPath, deps);
  const policy = readPolicy(state.root);
  if (!policy) {
    throw codedError(`${state.root} has no verification policy (${POLICY_PATH})`, "no-verify-policy", {
      hint: "Verify the way the repository's own instructions say. To give it a policy, see `verify` in docs/reference.md.",
    });
  }
  const plan = await planFor(policy, state, { full, into, force }, deps);
  const about = { mode: plan.mode, commit: state.commit, branch: state.branch, clean: state.clean, ...(plan.base ? { base: plan.base, changedFiles: plan.changed.length } : {}), ...(plan.deferred ? { deferred: plan.deferred } : {}) };
  if (dryRun) return { ok: true, dryRun: true, ...about, wouldRun: plan.picks.map(({ check, files }) => ({ name: check.name, commands: commandsFor(check, files.filter((f) => existsSync(path.join(state.root, f)))) })) };
  const checks = await runChecks(plan.picks, state, { ...opts, force }, deps);
  const cleaned = policy.outputs.length && checkoutOf(state.root)?.linked ? await cleanCheckout(state.root, policy.outputs, {}, deps) : null;
  const result = { ok: !checks.some((c) => c.status === "fail"), ...about, checks, ...(cleaned?.removed.length ? { cleaned: cleaned.removed } : {}) };
  return { ...result, summary: summaryOf(result) };
}
