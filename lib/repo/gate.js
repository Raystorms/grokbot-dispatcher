import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { buildJob } from "../compute/job.js";
import { queueConfig } from "../compute/kinds.js";
import { stoppedText } from "../compute/memory-guard.js";
import { withTurn } from "../compute/queue.js";
import { redactSecrets } from "../redact.js";
import { pathsEqual } from "../fs-paths.js";
import { computeSettings } from "../state/settings.js";
import { branchUpstreams, changedFiles, checkoutRoot, commitOf, fetchOrigin, gitYes, listCheckouts, viewPullRequest } from "./git.js";
import { watchLeftovers } from "./leftovers.js";
import { npmCommand, runProcess } from "./run.js";
import { watchCode } from "./same-code.js";
import { testCounts } from "./test-counts.js";
import { checkoutState, planFor, policyOnOrigin, runChecks } from "./verify.js";
import { asksForChecks } from "./verify-policy.js";
import { sleep } from "../timeouts.js";

/**
 * `gate --pr <n>`: whether a pull request is ready to merge, checked in the local checkout of its head branch. Read
 * only: the one thing it writes is `origin/<base>` and `origin/<head>` (a fetch updates those remote-tracking refs);
 * it never checks out, resets, cleans, stops or deletes anything. Checks, in order:
 *   checkout    a checkout of the PR's head exists (the --repo-path given, or one of its repository's worktrees): on its
 *               head branch, or on a branch of another name at its head commit (findCheckout)
 *   fetch       `git fetch origin <base> <head>` worked
 *   head        the checkout's HEAD is the PR's head commit
 *   up-to-date  origin/<base> is an ancestor of HEAD (the branch has the base's latest), at the start and again at the end
 *   clean       no changed, staged or untracked files
 *   privacy     the repository's own `scripts/privacy-scan.mjs --base origin/<base> --head HEAD`, when it has one
 *   tests       `npm test` within the timeout, when package.json has a test script; in a repository with a verification
 *               policy (lib/repo/verify.js, the one its base branch has), what that asks for here instead: the full suite
 *               where the repository runs it, else the targeted checks, and none that already passed on this very code
 *   leftovers   no process the tests left running in the checkout, and none of the suite's helpers (leftovers.js)
 *   mergeable   GitHub says open, not a draft, MERGEABLE and CLEAN (or HAS_HOOKS), and the head didn't move meanwhile
 * A check is `pass`, `fail` or `skip` (with why). The tests (and the leftover scan) only run when every check
 * before them passed: a gate that already failed doesn't spend minutes on them.
 */

export const DEFAULT_TEST_TIMEOUT_MS = 30 * 60_000;
const PRIVACY_TIMEOUT_MS = 5 * 60_000;
/** GitHub works out mergeability lazily: UNKNOWN is asked again this many times, this far apart. */
const MERGEABLE_TRIES = 4;
const MERGEABLE_WAIT_MS = 3_000;
const MERGE_STATES_OK = new Set(["CLEAN", "HAS_HOOKS"]);
/** Lines of a failed step's output kept in its detail. */
const TAIL_LINES = 15;
const TAIL_MAX = 2_000;


/** The last lines of a step's output, redacted: what a failure looks like. */
function tail(r) {
  const text = `${r.stdout ?? ""}\n${r.stderr ?? ""}`.split(/\r?\n/).filter((l) => l.trim());
  return redactSecrets(text.slice(-TAIL_LINES).join("\n")).slice(-TAIL_MAX);
}

/** The repository's test script, or null (no package.json, or none in it). */
function testScript(checkout) {
  try {
    const pkg = JSON.parse(readFileSync(path.join(checkout, "package.json"), "utf8"));
    return typeof pkg?.scripts?.test === "string" && pkg.scripts.test.trim() ? pkg.scripts.test : null;
  } catch {
    return null;
  }
}

/**
 * The checkout of the PR's head: its branch `branch` (the PR's head ref) at `sha` (its head commit). The branch a
 * thread pushed may have another name locally (`git push origin local:feature`), so the PR's head commit counts as
 * much as its name. In order, `dir`'s own checkout before the repository's other worktrees at each step:
 *   1. one on `branch` at `sha`;
 *   2. one on a branch that tracks `origin/<branch>` at `sha`;
 *   3. one on another branch at `sha`, never the PR's base `base` (a checkout of the base at the same commit is not
 *      the PR's), then one with `sha` detached;
 *   4. one on `branch` (its head check then fails, saying to push or pull);
 *   5. one on a branch that tracks `origin/<branch>`.
 * @returns {Promise<{ path: string, branch: string | null } | null>}
 */
async function findCheckout(dir, branch, sha, deps = {}, base = null) {
  const root = await checkoutRoot(dir, deps);
  const checkouts = await listCheckouts(root, deps);
  const own = checkouts.find((c) => pathsEqual(c.path, root));
  const ordered = own ? [{ ...own, path: root }, ...checkouts.filter((c) => c !== own)] : checkouts;
  const head = String(sha ?? "").toLowerCase();
  const pick = (pred) => ordered.find(pred) ?? null;
  const upstreams = await branchUpstreams(root, deps).catch(() => new Map());
  const tracks = (c) => Boolean(c.branch) && upstreams.get(c.branch) === `origin/${branch}`;
  const found =
    pick((c) => c.branch === branch && c.head === head) ??
    pick((c) => tracks(c) && c.head === head) ??
    pick((c) => c.branch && c.branch !== base && c.head === head) ??
    pick((c) => !c.branch && c.head === head) ??
    pick((c) => c.branch === branch) ??
    pick(tracks);
  return found ? { path: found.path, branch: found.branch } : null;
}

/** The PR again until GitHub has worked out whether it merges (UNKNOWN), at most MERGEABLE_TRIES times. */
async function settledView(pr, cwd, deps) {
  let view;
  for (let i = 0; i < MERGEABLE_TRIES; i++) {
    view = await viewPullRequest(pr, cwd, deps);
    if (view.mergeable !== "UNKNOWN" && view.mergeStateStatus !== "UNKNOWN") break;
    if (i < MERGEABLE_TRIES - 1) await (deps.sleep ?? sleep)(MERGEABLE_WAIT_MS);
  }
  return view;
}

function mergeableCheck(view, headSha) {
  const problems = [];
  if (view.state !== "OPEN") problems.push(`it is ${String(view.state).toLowerCase()}`);
  if (view.isDraft) problems.push("it is a draft");
  if (view.mergeable !== "MERGEABLE") problems.push(`mergeable is ${view.mergeable}`);
  if (!MERGE_STATES_OK.has(view.mergeStateStatus)) problems.push(`merge state is ${view.mergeStateStatus}`);
  if (headSha && view.headRefOid !== headSha) problems.push(`its head moved to ${view.headRefOid.slice(0, 12)} during the gate`);
  return problems.length
    ? { name: "mergeable", status: "fail", detail: `GitHub won't merge it: ${problems.join("; ")}` }
    : { name: "mergeable", status: "pass", detail: `${view.mergeable}, ${view.mergeStateStatus}` };
}

/** The tests wait for their turn in the device's compute queue this long at most; someone is waiting for the gate. */
const QUEUE_WAIT_MS = 60 * 60_000;
/** The gate was asked for by someone who waits for it: the owner being at the machine doesn't hold it. */
const QUEUED = { ignoreOwner: true, maxWaitMs: QUEUE_WAIT_MS };

/**
 * `npm test`, its turn in the compute queue first: `{ status, detail, tests }`. The timeout counts from its start. What
 * it says has to be about `head`: a checkout that changed while it waited or ran fails it.
 */
async function npmTests({ checkout, head, leftovers }, timeoutMs, deps) {
  const settings = deps.computeSettings ?? computeSettings();
  const job = buildJob({ argv: ["npm", "test"], cwd: checkout, kind: "tests", label: "gate: npm test", ...QUEUED }, settings, deps);
  const code = watchCode({ root: checkout, commit: head }, deps);
  const turn = await withTurn(
    job,
    async ({ env, started, memoryStop }) => {
      const changed = await code.atTurn();
      if (changed) throw new Error(`The checkout changed while the tests waited for their turn: ${changed}`);
      await leftovers.beforeRun();
      const r = await (deps.run ?? runProcess)(npmCommand(), ["test"], { cwd: checkout, timeoutMs, env: { ...process.env, ...env }, started });
      const memoryStopped = memoryStop();
      return { ...r, ok: r.code === 0 && !r.timedOut && !memoryStopped, memoryStopped };
    },
    { config: queueConfig(settings), ...QUEUED, onWait: (w) => deps.onWait?.("npm test", w) },
    deps,
  );
  const r = turn.result;
  const counts = testCounts(`${r.stdout}\n${r.stderr}`);
  const changed = await code.afterRun();
  const ok = r.ok && !(counts?.fail > 0) && !changed;
  const what = counts ? `${counts.pass ?? "?"}/${counts.tests} passed, ${counts.fail ?? 0} failed${counts.skipped ? `, ${counts.skipped} skipped` : ""}` : `exit ${r.code}`;
  return {
    status: ok ? "pass" : "fail",
    detail: ok ? what : r.memoryStopped ? stoppedText(r.memoryStopped) : r.timedOut ? `timed out after ${Math.round(timeoutMs / 60_000)} min` : changed ? `${what}, but the checkout changed while they ran: ${changed}` : `${what}\n${tail(r)}`,
    tests: { ...(counts ?? {}), exitCode: r.code, ms: r.ms, ...(r.timedOut ? { timedOut: true } : {}) },
  };
}

/** What the repository's policy asks for on this PR, run or found already passed on its head: as npmTests. */
async function policyTests(policy, { checkout, branch, base, head, leftovers }, deps) {
  const state = { ...(await checkoutState(checkout, deps)), branch };
  if (state.commit !== head || !state.clean) throw new Error(`The checkout changed while the gate ran: it is at ${state.commit.slice(0, 12)}${state.clean ? "" : " with uncommitted changes"}`);
  const full = await planFor(policy, state, { full: true, into: base }, deps);
  const plan = full.deferred ? await planFor(policy, state, { full: false, into: base }, deps) : full;
  const checks = await runChecks(plan.picks, state, { settings: deps.computeSettings ?? computeSettings(), ...QUEUED, onlyThisCode: true, onWait: deps.onWait, beforeRun: leftovers.beforeRun, afterRun: leftovers.afterRun }, deps);
  const failed = checks.find((c) => c.status === "fail");
  const said = checks.map((c) => `${c.name} ${c.reused ? `passed at ${c.at}` : c.status}${c.counts ? ` (${c.counts.pass}/${c.counts.tests})` : ""}`).join(", ") || "no check is listed for these changes";
  const counted = checks.filter((c) => c.counts).map((c) => c.counts);
  const total = (field) => counted.reduce((n, c) => n + (c[field] ?? 0), 0);
  return {
    status: failed ? "fail" : checks.length ? "pass" : "skip",
    detail: `${full.deferred ? `targeted checks: ${said}; ${full.deferred}` : said}${failed ? `\n${failed.tail}` : ""}`,
    tests: { ...(counted.length ? { tests: total("tests"), pass: total("pass"), fail: total("fail") } : {}), ms: checks.reduce((n, c) => n + (c.reused ? 0 : c.ranMs ?? 0), 0), policy: full.deferred ? "targeted" : "full", checks: checks.map(({ tail: _tail, ...c }) => c) },
  };
}

/** What runs the gate's tests, or null when the repository has neither a policy nor a test script. Never rejects. */
async function testsFor(pr, timeoutMs, deps) {
  const failed = (e) => ({ status: "fail", detail: e.message, tests: null });
  let policy;
  try {
    policy = await policyOnOrigin(pr.base, pr.checkout, deps);
  } catch (e) {
    return async () => failed(e);
  }
  const byPolicy = asksForChecks(policy);
  if (!byPolicy && !testScript(pr.checkout)) return null;
  return () => (byPolicy ? policyTests(policy, pr, deps) : npmTests(pr, timeoutMs, deps)).catch(failed);
}

/**
 * Run the gate. `deps`: run (runProcess), sleep, now, scan (processesInside), testTimeoutMs (tests),
 * computeSettings (`settings.json`'s `compute`) and onWait (`(what, wait)`: the tests wait for the compute queue).
 * @param {{ pr: number, repoPath?: string, testTimeoutMs?: number }} opts
 * @returns {Promise<object>} the gate's result: `passed`, `checks`, `tests`, `headSha`, `checkout`, `localBranch` (the
 *   branch checked out there, which may be named otherwise than the PR's `branch`; null when detached), `summary`, …
 */
export async function runGate({ pr, repoPath = process.cwd(), testTimeoutMs = DEFAULT_TEST_TIMEOUT_MS }, deps = {}) {
  const dir = path.resolve(repoPath);
  const view = await viewPullRequest(pr, dir, deps);
  const branch = view.headRefName;
  const base = view.baseRefName;
  const checks = [];
  const add = (name, status, detail) => checks.push({ name, status, ...(detail ? { detail } : {}) });
  const failedSoFar = () => checks.filter((c) => c.status === "fail").map((c) => c.name);
  let tests = null;
  let headSha = null;

  const found = await findCheckout(dir, branch, view.headRefOid, deps, base);
  const checkout = found?.path ?? null;
  const localBranch = found ? found.branch : null;
  if (!checkout) add("checkout", "fail", `no local checkout has ${branch} or its head ${view.headRefOid.slice(0, 12)} checked out: pass --repo-path <its checkout>`);
  else add("checkout", "pass", localBranch && localBranch !== branch ? `${checkout} (local branch ${localBranch}, pushed as ${branch})` : checkout);

  if (checkout) {
    let fetched = true;
    try {
      await fetchOrigin(checkout, [base, branch], deps);
      add("fetch", "pass", `origin/${base}, origin/${branch}`);
    } catch (e) {
      fetched = false;
      add("fetch", "fail", e.message);
    }
    headSha = await commitOf("HEAD", checkout, deps);
    add("head", headSha === view.headRefOid ? "pass" : "fail", headSha === view.headRefOid ? headSha : `local HEAD ${headSha?.slice(0, 12) ?? "(none)"} is not the PR's head ${view.headRefOid.slice(0, 12)}: push it, or pull`);
    if (!fetched) add("up-to-date", "skip", "the fetch failed");
    else {
      const has = await gitYes(["merge-base", "--is-ancestor", `origin/${base}`, "HEAD"], checkout, deps).catch(() => null);
      add("up-to-date", has ? "pass" : "fail", has ? `has origin/${base}` : has === false ? `origin/${base} has commits this branch lacks: merge it in` : `origin/${base} could not be compared`);
    }
    const dirty = await changedFiles(checkout, deps);
    add("clean", dirty.length ? "fail" : "pass", dirty.length ? `${dirty.length} changed or untracked: ${dirty.slice(0, 5).join(", ")}` : null);

    if (!existsSync(path.join(checkout, "scripts", "privacy-scan.mjs"))) add("privacy", "skip", "the repository has no scripts/privacy-scan.mjs");
    else if (!fetched) add("privacy", "skip", "the fetch failed");
    else {
      const r = await (deps.run ?? runProcess)(process.execPath, ["scripts/privacy-scan.mjs", "--base", `origin/${base}`, "--head", "HEAD"], { cwd: checkout, timeoutMs: PRIVACY_TIMEOUT_MS });
      add("privacy", r.code === 0 ? "pass" : "fail", r.code === 0 ? null : r.timedOut ? "timed out" : tail(r));
    }

    const before = failedSoFar();
    // A child of the run may take a moment to go after its parent exited.
    const leftovers = watchLeftovers(checkout, { scan: deps.scan, settle: () => (deps.sleep ?? sleep)(deps.settleMs ?? 1_000) });
    const runTests = before.length ? null : await testsFor({ checkout, branch, base, head: view.headRefOid, leftovers }, deps.testTimeoutMs ?? testTimeoutMs, deps);
    if (!runTests) {
      add("tests", "skip", before.length ? `not run: ${before.join(", ")} failed first` : "package.json has no test script");
      add("leftovers", "skip", "no tests ran");
    } else {
      const ran = await runTests();
      tests = ran.tests;
      add("tests", ran.status, ran.detail);
      const left = await leftovers.report();
      add("leftovers", left.status, left.detail);
    }
  }

  // The base again, last: a PR landed on it while the tests ran leaves this branch behind, and GitHub may still call it
  // CLEAN (when the base's protection doesn't ask for an up-to-date branch).
  const upToDate = checks.find((c) => c.name === "up-to-date");
  if (checkout && upToDate?.status === "pass") {
    const still = await fetchOrigin(checkout, [base], deps)
      // The gated commit (HEAD was it at the start), not HEAD now: the checkout may have moved meanwhile.
      .then(() => gitYes(["merge-base", "--is-ancestor", `origin/${base}`, view.headRefOid], checkout, deps))
      .catch(() => null);
    if (still !== true) {
      upToDate.status = "fail";
      upToDate.detail = still === false ? `origin/${base} moved on while the gate ran: merge it in` : `origin/${base} could not be fetched again at the end`;
    }
  }

  // Asked last, so a head pushed during the tests shows.
  let final = view;
  try {
    final = await settledView(pr, dir, deps);
    checks.push(mergeableCheck(final, view.headRefOid));
  } catch (e) {
    add("mergeable", "fail", e.message);
  }

  const failed = failedSoFar();
  const passed = failed.length === 0;
  return {
    pr: view.number ?? pr,
    url: view.url ?? null,
    branch,
    base,
    headSha: view.headRefOid,
    checkout,
    localBranch,
    passed,
    checks,
    tests,
    mergeable: final.mergeable ?? null,
    mergeStateStatus: final.mergeStateStatus ?? null,
    summary: summaryLine({ pr: view.number ?? pr, passed, failed, tests, headSha: view.headRefOid }),
  };
}

function summaryLine({ pr, passed, failed, tests, headSha }) {
  const counts = tests && Number.isFinite(tests.tests) ? `, tests ${tests.pass ?? "?"}/${tests.tests} passed` : "";
  return `PR #${pr} at ${headSha.slice(0, 12)}: ${passed ? "gate passed" : `gate failed (${failed.join(", ")})`}${counts}`;
}

/** The gate as text for a person (stderr): one line per check, then the summary. */
export function gateText(result) {
  const mark = { pass: "PASS", fail: "FAIL", skip: "skip" };
  const lines = result.checks.map((c) => `${mark[c.status]}  ${c.name}${c.detail ? `: ${String(c.detail).split("\n")[0]}` : ""}`);
  return `${lines.join("\n")}\n${result.summary}\n`;
}
