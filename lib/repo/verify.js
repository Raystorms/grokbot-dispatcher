/**
 * `verify`: a repository's own verification policy (lib/repo/verify-policy.js) run on a checkout. Plain `verify` runs
 * the checks the changed files call for; `--full` the full suite, when this is where the repository runs it. Each
 * check goes through the device's compute queue, and one that already passed on exactly this code isn't run again, so a
 * full suite runs once on the final commit however often it is asked for. The gate (lib/repo/gate.js) uses the same.
 */
import { createHash } from "node:crypto";
import { closeSync, existsSync } from "node:fs";
import path from "node:path";
import { codedError } from "../coded-error.js";
import { checkoutOf } from "../compute/job.js";
import { stoppedText } from "../compute/memory-guard.js";
import { runQueued } from "../compute/run.js";
import { normalizePathForCompare } from "../fs-paths.js";
import { redactStrict } from "../redact.js";
import { recordedPass, recordPass } from "../state/verify-store.js";
import { inGroups } from "../text.js";
import { cleanAfterJob } from "./clean-outputs.js";
import { branchOf, changedFiles, checkoutRoot, commitOf, git } from "./git.js";
import { runProcess } from "./run.js";
import { changesFrom, watchCode } from "./same-code.js";
import { testCounts } from "./test-counts.js";
import { endOfLog, openLog } from "./verify-log.js";
import { asksForChecks, FILES_ARG, fullRunsHere, parsePolicy, POLICY_PATH, readPolicy, targetedChecks } from "./verify-policy.js";

/** A check that says no limit of its own is stopped after this long. */
const CHECK_TIMEOUT_MIN = 120;
/** Characters of file names one command line gets; more files are given in several runs (cmd.exe takes 8191 in all). */
const FILES_PER_RUN_CHARS = 6_000;
/** What is kept of a failed check's output in the JSON; the whole of it is in its log file. */
const TAIL_LINES = 30;
const TAIL_MAX = 4_000;

const lines = (text) => text.split(/\r?\n/).filter(Boolean);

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
  const { tracked, untracked } = await changesFrom((await git(["merge-base", base, "HEAD"], root, deps)).trim(), root, deps);
  return [...new Set([...tracked, ...untracked])].sort();
}

/** A check's command lines: the files it was chosen for, as seen from where it runs, put in place of `{files}`, over several runs when they are many. */
export function commandsFor(check, files) {
  if (!check.run.includes(FILES_ARG)) return [check.run];
  const seenFrom = `/${check.cwd ?? ""}`;
  // A name that starts with a dash would read as an option.
  const names = files.map((f) => path.posix.relative(seenFrom, `/${f}`)).map((f) => (f.startsWith("-") ? `./${f}` : f));
  return inGroups(names, FILES_PER_RUN_CHARS).map((group) => check.run.flatMap((w) => (w === FILES_ARG ? group : [w])));
}

const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const passKey = (state, check, commands) => digest([normalizePathForCompare(checkoutOf(state.root)?.shared ?? state.root), check.name, check.cwd ?? "", commands, state.tree]).slice(0, 32);

const reusedPass = (pass) => ({ status: "pass", reused: true, commit: pass.commit, at: new Date(pass.atMs).toISOString(), ranMs: pass.ms, ...(pass.counts ? { counts: pass.counts } : {}) });

/** Strictly redacted: a tool that prints the remote it talks to may print the credential in its URL. */
const endOf = (text) => redactStrict(lines(text).slice(-TAIL_LINES).join("\n")).slice(-TAIL_MAX);

/**
 * Run one check's commands, one after the other until one fails; its output goes to a log file of its own.
 * @param {{ key: string | null, passed: () => object | null, keep: (pass: object) => object, code: object | null, wait: { leftMs?: number } }} known
 *   `key`: what its pass is recorded under, when it can be; `passed`: the pass recorded for it, looked for again when its
 *   turn comes (another run may have been first); `keep`: records one, done before the turn is given up, so the next run
 *   finds it; `code`: from watchCode; `wait`: what is left of the time all checks may wait
 */
async function runCheck(check, commands, state, { key, passed, keep, code, wait }, opts, deps) {
  let log = null;
  const out = { waitedMs: 0, ranMs: 0 };
  let changed = null;
  let verdict = null;
  const judge = (result) => {
    const text = endOfLog(log.file);
    const counts = testCounts(text);
    const ran = { ...(counts ? { counts } : {}), ...(changed ? { changed } : {}), log: log.file };
    if (!result.ok || counts?.fail > 0) return { status: "fail", ...ran, exitCode: result.exitCode, ...(result.timedOut ? { timedOut: true } : {}), tail: result.memoryStopped ? `${stoppedText(result.memoryStopped)}\n${endOf(text)}` : endOf(text) };
    return changed && opts.onlyThisCode ? { status: "fail", ...ran, tail: `The checkout changed while it ran: ${changed}` } : { status: "pass", ...ran };
  };
  try {
    for (const [i, argv] of commands.entries()) {
      const atTurn = async () => {
        changed = (await code?.atTurn()) ?? null;
        if (changed && opts.onlyThisCode) throw new Error(`The checkout changed while ${check.name} waited for its turn: ${changed}`);
        const pass = changed || i > 0 ? null : passed();
        if (pass) return pass;
        log ??= openLog(`${path.basename(state.root)}-${digest(state.root).slice(0, 8)}-${check.name}`, deps);
        await opts.beforeRun?.();
        return null;
      };
      const atEnd = async (result, ranMs) => {
        out.ranMs += ranMs;
        await opts.afterRun?.();
        changed ??= (await code?.afterRun(check.rewrites)) ?? null;
        if (result.ok && i < commands.length - 1) return;
        verdict = judge(result);
        if (verdict.status === "pass" && !changed) Object.assign(verdict, keep({ ms: out.ranMs, ...(verdict.counts ? { counts: verdict.counts } : {}) }));
      };
      const turn = await runQueued(
        { argv, cwd: path.resolve(state.root, check.cwd ?? "."), kind: check.kind, needs: check.needs, name: `verify ${check.name}`, output: check.output && path.resolve(state.root, check.output), once: opts.force ? null : key, ignoreOwner: opts.ignoreOwner },
        { settings: opts.settings, maxWaitMs: wait.leftMs === undefined ? undefined : Math.max(0, wait.leftMs), timeoutMs: (check.timeoutMinutes ?? CHECK_TIMEOUT_MIN) * 60_000, stdio: () => ["ignore", log.fd, log.fd], onWait: (w) => opts.onWait?.(check.name, w), atTurn, atEnd, onStart: () => opts.onStart?.(check.name) },
        deps,
      );
      out.waitedMs += turn.waitedMs;
      if (wait.leftMs !== undefined) wait.leftMs -= turn.waitedHereMs;
      if (turn.result.instead) return { ...reusedPass(turn.result.instead), waitedMs: out.waitedMs };
      if (verdict) break;
    }
  } finally {
    if (log) closeSync(log.fd);
  }
  return { ...verdict, ...out };
}

/**
 * Run checks in order, each once: one that passed on exactly this code before is reported as it was (`reused`).
 * @param {{ check: object, files: string[] }[]} picks
 * @param {object} state from checkoutState
 * @param {{ force?: boolean, onlyThisCode?: boolean, settings?: object, maxWaitMs?: number, ignoreOwner?: boolean, onWait?: Function, onStart?: Function, beforeRun?: Function, afterRun?: Function }} opts
 *   `maxWaitMs`: for all of them together; `beforeRun` and `afterRun`: around each command, within its turn;
 *   `onlyThisCode`: a checkout that changed while a check waited or ran fails it, instead of only being said (`changed`)
 * @returns {Promise<object[]>} `{ name, status: "pass" | "fail" | "skip", reused?, counts?, changed?, notKept?, waitedMs, ranMs, log?, tail? }`
 */
export async function runChecks(picks, state, opts, deps = {}) {
  const results = [];
  const wait = { leftMs: opts.maxWaitMs };
  const code = state.clean ? watchCode(state, deps) : null;
  for (const { check, files } of picks) {
    const there = files.filter((f) => existsSync(path.join(state.root, f)));
    const commands = commandsFor(check, there);
    if (!commands.length) {
      results.push({ name: check.name, status: "skip", why: "every file it would check was deleted" });
      continue;
    }
    const key = state.clean ? passKey(state, check, commands) : null;
    const passed = () => (key && !opts.force ? recordedPass(key, deps) : null);
    const keep = (pass) => {
      try {
        if (key) recordPass(key, { commit: state.commit, atMs: (deps.now ?? Date.now)(), ...pass }, deps);
        return {};
      } catch (e) {
        // It passed all the same; it only runs again next time.
        return { notKept: e.message };
      }
    };
    const before = passed();
    const r = before ? reusedPass(before) : await runCheck(check, commands, state, { key, passed, keep, code, wait }, opts, deps);
    results.push({ name: check.name, ...r });
  }
  return results;
}

/**
 * The policy a branch has on origin, or null when it has none. Read from there, so the work being judged can't change
 * it. Throws when that can't be told: "no policy" would mean no checks.
 */
export async function policyOnOrigin(branch, root, deps = {}) {
  const ref = `origin/${branch}`;
  if (!(await git(["ls-tree", "--full-tree", "--name-only", ref, "--", POLICY_PATH], root, deps)).trim()) return null;
  return parsePolicy(await git(["show", `${ref}:${POLICY_PATH}`], root, deps), `${ref}:${POLICY_PATH}`);
}

const everyFile = (names, policy) => names.map((name) => ({ check: policy.checks.get(name), files: [] }));

/** What `policy` asks for here: the targeted checks for the changes, or the full suite (`deferred`: it runs elsewhere). */
export async function planFor(policy, state, { full, into = null, force = false }, deps = {}) {
  if (full) {
    const goesInto = into ?? policy.base ?? (await baseRef(null, state.root, deps).catch(() => null))?.replace(/^origin\//, "") ?? null;
    const here = fullRunsHere(policy, { branch: state.branch, into: goesInto });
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
  const changed = checks.find((c) => c.changed)?.changed;
  const notThis = changed ? `; the checkout changed meanwhile (${changed}), so this is no result for that commit: run it again on the code you keep` : "";
  return `${mode === "full" ? "Full suite" : "Targeted checks"} ${failed.length ? "failed" : "passed"} at ${at}: ${said}${notThis}`;
}

/**
 * @param {{ repoPath: string, full?: boolean, into?: string | null, force?: boolean, dryRun?: boolean }} what `into`: the
 *   branch the work goes into (default: the policy's base, else origin's default branch); `force`: run what would be reused or runs elsewhere
 * @param {object} opts what runChecks takes
 * @returns {Promise<object>} `ok` (nothing failed), `mode`, `commit`, `clean`, `checks`, `summary`, … (`verify` in docs/reference.md)
 */
export async function verify({ repoPath, full = false, into = null, force = false, dryRun = false }, opts = {}, deps = {}) {
  const state = await checkoutState(repoPath, deps);
  const policy = readPolicy(state.root);
  if (!asksForChecks(policy)) {
    throw codedError(policy ? `${POLICY_PATH} of ${state.root} names no checks` : `${state.root} has no verification policy (${POLICY_PATH})`, "no-verify-policy", {
      hint: "Verify the way the repository's own instructions say. To give it a policy, see `verify` in docs/reference.md.",
    });
  }
  const plan = await planFor(policy, state, { full, into, force }, deps);
  const about = { mode: plan.mode, commit: state.commit, branch: state.branch, clean: state.clean, ...(plan.base ? { base: plan.base, changedFiles: plan.changed.length } : {}), ...(plan.deferred ? { deferred: plan.deferred } : {}) };
  if (dryRun) return { ok: true, dryRun: true, ...about, wouldRun: plan.picks.map(({ check, files }) => ({ name: check.name, commands: commandsFor(check, files.filter((f) => existsSync(path.join(state.root, f)))) })) };
  const checks = await runChecks(plan.picks, state, { ...opts, force }, deps);
  const result = { ok: !checks.some((c) => c.status === "fail"), ...about, checks, ...(await cleanAfterJob(state.root, deps)) };
  return { ...result, summary: summaryOf(result) };
}
