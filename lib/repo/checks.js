import path from "node:path";
import { redactStrict } from "../redact.js";
import { withTimeout } from "../timeouts.js";
import { headCommit } from "../wake/result.js";
import { listThreads } from "../state/thread-store.js";
import { expandHome } from "../paths.js";
import { pathsEqual } from "../worktree/paths.js";
import { checkoutRoot, gh, git, listCheckouts, repoArgs, viewPullRequest } from "./git.js";

/**
 * A pull request's GitHub checks, read with `gh` (`pr-status` and the watcher's merge-when-green, lib/repo/merge-advance.js):
 * each check with its state and whether the base branch requires it, a short log excerpt for each failed GitHub
 * Actions job, and how the same check did on the base branch's last few commits (a check that fails there too is
 * flaky or broken on the base, not the PR's doing). Read only.
 */

/** Lines of a failed job's log kept, and the excerpt's size cap (characters). */
export const LOG_LINES = 40;
export const LOG_MAX = 4_000;
/** Base-branch commits whose check runs are compared. */
export const BASE_RUNS = 5;
const NAME_MAX = 200;

/** gh's `bucket` for a check: what grokbot-dispatcher calls its conclusion. */
const PASSING = new Set(["pass", "skipping"]);
const FAILING = new Set(["fail", "cancel"]);

/** `owner/name` of a GitHub pull request URL, or null. */
export function repoOfUrl(url) {
  const m = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/\d+/i.exec(String(url ?? ""));
  return m ? `${m[1]}/${m[2]}` : null;
}

/** `--repo <owner/name>`: checked, as given (null when not given). */
export function repoSlug(raw) {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim();
  if (!/^[\w.-]+\/[\w.-]+$/.test(s)) throw new Error(`Invalid --repo "${raw}" (expected <owner>/<name>)`);
  return s;
}

/** gh's JSON answer (null when `accept` took its failure as an answer). */
async function ghJson(args, cwd, deps, accept) {
  const out = await gh(args, cwd, deps, { accept });
  return out === null ? null : JSON.parse(out || "null");
}

const noChecks = (r) => /no (required )?checks reported/i.test(`${r.stderr ?? ""}${r.stdout ?? ""}`);
const clip = (s, max = NAME_MAX) => redactStrict(String(s ?? "")).slice(0, max);

/** The run and job ids of a GitHub Actions check (its link `…/actions/runs/<run>/job/<job>`), or null. */
export function actionsJob(link) {
  const m = /\/actions\/runs\/(\d+)(?:\/job\/(\d+))?/.exec(String(link ?? ""));
  return m ? { runId: m[1], jobId: m[2] ?? null } : null;
}

/**
 * The PR's checks (`gh pr checks <n> --json`), each `{ name, workflow, state, conclusion, required, link,
 * startedAt, completedAt }`: `conclusion` is gh's bucket (`pass`, `fail`, `pending`, `skipping`, `cancel`) and
 * `required` whether the base branch's protection requires it. When it requires none, `requiredSet` is false and
 * every check counts as required (waiting for "green" means all of them).
 */
export async function readChecks({ pr, repo, cwd }, deps = {}) {
  const fields = "name,state,bucket,link,workflow,startedAt,completedAt";
  const [all, req] = (
    await Promise.all([
      ghJson(["pr", "checks", String(pr), ...repoArgs(repo), "--json", fields], cwd, deps, noChecks),
      ghJson(["pr", "checks", String(pr), ...repoArgs(repo), "--required", "--json", "name"], cwd, deps, noChecks),
    ])
  ).map((x) => (Array.isArray(x) ? x : []));
  const requiredNames = new Set(req.map((c) => c?.name).filter(Boolean));
  const requiredSet = requiredNames.size > 0;
  const checks = all.map((c) => ({
    name: clip(c?.name),
    ...(c?.workflow ? { workflow: clip(c.workflow) } : {}),
    state: String(c?.state ?? "").toUpperCase() || null,
    conclusion: String(c?.bucket ?? "").toLowerCase() || "pending",
    required: requiredSet ? requiredNames.has(c?.name) : true,
    ...(c?.link ? { link: String(c.link).slice(0, 300) } : {}),
    ...(c?.startedAt ? { startedAt: c.startedAt } : {}),
    ...(c?.completedAt ? { completedAt: c.completedAt } : {}),
  }));
  return { checks, requiredSet };
}

/** Each check's verdict: `pass`, `fail` or `pending`. */
export const checkVerdict = (c) => (PASSING.has(c.conclusion) ? "pass" : FAILING.has(c.conclusion) ? "fail" : "pending");

/**
 * The last LOG_LINES meaningful lines of a failed Actions job's log (`gh run view <run> --job <job> --log-failed`),
 * without gh's job/step/timestamp columns, redacted as wake text, at most LOG_MAX characters. Null when it can't be read.
 */
export async function failedLogExcerpt(link, { repo, cwd }, deps = {}) {
  const job = actionsJob(link);
  if (!job?.jobId) return null;
  const out = await gh(["run", "view", job.runId, ...repoArgs(repo), "--job", job.jobId, "--log-failed"], cwd, deps, { accept: () => true });
  if (out === null) return null;
  const lines = out
    .split(/\r?\n/)
    .map((l) => l.replace(/^[^\t]*\t[^\t]*\t/, "").replace(/^﻿?\d{4}-\d\d-\d\dT[\d:.]+Z ?/, "").trimEnd())
    .filter((l) => l.trim() && !/^##\[(?:group|endgroup)\]/.test(l));
  if (!lines.length) return null;
  const text = redactStrict(lines.slice(-LOG_LINES).join("\n"));
  return text.length > LOG_MAX ? text.slice(-LOG_MAX) : text;
}

/**
 * How each named check did on the base branch's last BASE_RUNS commits (the commits' check runs, `gh api`):
 * name -> `{ runs, passed, failed, hint }`. Empty when the base's history can't be read.
 */
export async function baseHistory(names, { repo, base, cwd }, deps = {}) {
  const out = {};
  if (!names.length || !repo || !base) return out;
  let commits;
  try {
    commits = await ghJson(["api", `repos/${repo}/commits?sha=${encodeURIComponent(base)}&per_page=${BASE_RUNS}`], cwd, deps);
  } catch {
    return out;
  }
  const tally = Object.fromEntries(names.map((n) => [n, { runs: 0, passed: 0, failed: 0 }]));
  // Only the three fields each run needs (`--jq`): a commit's full check runs can be larger than the output kept.
  const shas = (Array.isArray(commits) ? commits : []).slice(0, BASE_RUNS).map((c) => c?.sha).filter((sha) => typeof sha === "string");
  const perCommit = await Promise.all(
    shas.map((sha) => ghJson(["api", `repos/${repo}/commits/${sha}/check-runs?per_page=100`, "--jq", "[.check_runs[] | {name, status, conclusion}]"], cwd, deps).then(
      (r) => (Array.isArray(r) ? r : []),
      () => null,
    )),
  );
  for (const runs of perCommit) {
    if (!runs) continue;
    for (const name of names) {
      const run = runs.find((x) => clip(x?.name) === name && x?.status === "completed");
      if (!run) continue;
      tally[name].runs++;
      if (run.conclusion === "success" || run.conclusion === "skipped" || run.conclusion === "neutral") tally[name].passed++;
      else tally[name].failed++;
    }
  }
  for (const [name, t] of Object.entries(tally)) {
    const hint = !t.runs
      ? `not run on ${base} lately`
      : t.failed && t.passed
        ? `flaky on ${base}: failed ${t.failed} of its last ${t.runs} runs there`
        : t.failed
          ? `failing on ${base} too (${t.failed} of ${t.runs})`
          : `passes on ${base} (${t.runs} of ${t.runs}): likely this PR`;
    out[name] = { ...t, flaky: t.failed > 0, hint };
  }
  return out;
}

/** Whether the checkout at `dir` has `origin` at GitHub repository `repo` (owner/name). */
async function originIs(dir, repo, deps) {
  try {
    const url = (await git(["remote", "get-url", "origin"], dir, deps)).trim();
    const m = /github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(url);
    return Boolean(m) && `${m[1]}/${m[2]}`.toLowerCase() === String(repo).toLowerCase();
  } catch {
    return false;
  }
}

/**
 * The bot's threads that own the PR's `branch`, newest first, Active before Settled. A branch name alone never counts
 * (another repository may have one of that name): a thread counts when its record lists the PR's link (`prUrl`), or
 * its worktree is on that branch and is one of the repository's local `checkouts` (when they are known) or, when they
 * aren't, a checkout whose `origin` is the PR's repository (`repo`). Each with its full id, and its branch tip in its
 * worktree (`reportedCommit`, what its wakes report as `result.commit`).
 */
export async function ownerThreads({ bot, branch, checkouts = null, repo = null, prUrl = null }, deps = {}) {
  if (!bot || !branch) return [];
  const list = deps.listThreads ?? listThreads;
  const byBranch = list({ bot, branch, newestFirst: true });
  const byPr = prUrl ? list({ bot, pr: prUrl, newestFirst: true }) : [];
  const recs = [];
  for (const r of [...byPr, ...byBranch]) {
    if (recs.some((x) => x.threadId === r.threadId)) continue;
    const linked = byPr.some((x) => x.threadId === r.threadId);
    const ours = linked || (r.worktreePath && (checkouts ? checkouts.some((c) => pathsEqual(c.path, r.worktreePath)) : repo && (await originIs(r.worktreePath, repo, deps))));
    if (ours) recs.push(r);
  }
  recs.sort((a, b) => (a.state === b.state ? String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")) : a.state === "active" ? -1 : 1));
  return Promise.all(
    recs.map(async (r) => {
      const reportedCommit = r.worktreePath ? await (deps.headCommit ?? headCommit)({ worktreePath: r.worktreePath, branch: r.branch }) : null;
      return {
        threadId: r.threadId,
        title: r.title ?? null,
        state: r.state,
        backend: r.backend,
        branch: r.branch ?? null,
        worktreePath: r.worktreePath ?? null,
        reportedCommit: reportedCommit ? reportedCommit.toLowerCase() : null,
      };
    }),
  );
}

/** The local checkouts of the repository at `repoPath` (null when it isn't one, or none is known). */
export async function localCheckouts(repoPath, deps = {}) {
  if (!repoPath) return null;
  try {
    return await listCheckouts(await checkoutRoot(path.resolve(expandHome(repoPath)), deps), deps);
  } catch {
    return null;
  }
}

/**
 * `pr-status`: everything a bot reads about a PR on a wake, in one answer. Read only.
 * @param {{ pr: number, repo?: string | null, repoPath?: string, bot?: string, cwd?: string }} opts
 */
export async function prStatus({ pr, repo = null, repoPath, bot }, deps = {}) {
  const cwd = path.resolve(expandHome(repoPath ?? deps.cwd ?? process.cwd()));
  const [view, { checks, requiredSet }] = await Promise.all([viewPullRequest(pr, cwd, deps, { repo }), readChecks({ pr, repo, cwd }, deps)]);
  const slug = repo ?? repoOfUrl(view.url);
  const failed = checks.filter((c) => checkVerdict(c) === "fail");
  const history = await baseHistory(
    [...new Set(failed.map((c) => c.name))],
    { repo: slug, base: view.baseRefName, cwd },
    deps,
  );
  const excerpts = await Promise.all(failed.map((c) => failedLogExcerpt(c.link, { repo, cwd }, deps)));
  failed.forEach((c, i) => {
    if (excerpts[i]) c.logExcerpt = excerpts[i];
    if (history[c.name]) c.onBase = history[c.name];
  });
  const required = checks.filter((c) => c.required);
  const count = (v) => required.filter((c) => checkVerdict(c) === v).length;
  const summary = { required: required.length, passed: count("pass"), failed: count("fail"), pending: count("pending") };
  const out = {
    pr: view.number ?? pr,
    url: view.url ?? null,
    repo: slug,
    state: view.state,
    isDraft: Boolean(view.isDraft),
    mergeable: view.mergeable ?? null,
    mergeStateStatus: view.mergeStateStatus ?? null,
    base: view.baseRefName,
    head: { ref: view.headRefName, sha: view.headRefOid },
    requiredChecksSet: requiredSet,
    checksSummary: summary,
    // No checks at all: nothing to be green or red (merge-when-green takes that as green after a grace).
    green: required.length ? summary.passed === required.length : null,
    ...(checks.length ? {} : { noChecks: true }),
    checks,
  };
  if (bot) {
    // A branch name alone may be another repository's: with a local checkout known, only its worktrees count.
    const checkouts = repoPath || !repo ? await localCheckouts(cwd, deps) : null;
    const owners = await ownerThreads({ bot, branch: view.headRefName, checkouts, repo: slug, prUrl: view.url }, deps);
    const t = owners[0];
    out.thread = t ? { ...t, headMatches: t.reportedCommit ? t.reportedCommit === String(view.headRefOid).toLowerCase() : null } : null;
    if (owners.length > 1) out.otherThreads = owners.slice(1).map((o) => o.threadId);
  }
  return out;
}

/** How long a wake's PR status is reused, and how long reading one may take (a wake waits for it). */
export const WAKE_PR_TTL_MS = 60_000;
export const WAKE_PR_TIMEOUT_MS = 15_000;

/**
 * A wake's one-line PR status (lib/watcher/core/wake-blocks.js): the PR's state, mergeability and its checks (the
 * required ones, every one when the base requires none) as passed / failed / pending, read with `gh` from the PR's
 * link. No logs, no base history: `pr-status` has those. Throws when gh can't answer.
 * @returns {Promise<{ url: string, number: number, state: string, isDraft?: true, mergeable: string | null,
 *   headSha?: string, checks: { passed: number, failed: number, pending: number }, line: string }>}
 */
export async function wakePrStatus(url, deps = {}) {
  const repo = repoOfUrl(url);
  const number = Number(/\/pull\/(\d+)/.exec(String(url ?? ""))?.[1]);
  if (!repo || !Number.isInteger(number)) throw new Error(`not a GitHub pull request link: ${url}`);
  const cwd = deps.cwd ?? process.cwd();
  const [view, { checks }] = await Promise.all([viewPullRequest(number, cwd, deps, { repo }), readChecks({ pr: number, repo, cwd }, deps)]);
  const counted = checks.filter((c) => c.required);
  const count = (v) => counted.filter((c) => checkVerdict(c) === v).length;
  const tally = { passed: count("pass"), failed: count("fail"), pending: count("pending") };
  const state = clip(view.state, 20).toUpperCase() || "UNKNOWN";
  const mergeable = view.mergeable ? clip(view.mergeable, 20).toUpperCase() : null;
  const line = [
    `PR #${number} ${state}${view.isDraft ? " (draft)" : ""}`,
    mergeable ? mergeable.toLowerCase() : "mergeable unknown",
    counted.length ? `checks ${tally.passed} passed, ${tally.failed} failed, ${tally.pending} pending` : "no checks",
  ].join(", ");
  const headSha = /^[0-9a-f]{40,64}$/i.test(String(view.headRefOid ?? "")) ? String(view.headRefOid).toLowerCase() : null;
  return { url: `https://github.com/${repo}/pull/${number}`, number, state, ...(view.isDraft ? { isDraft: true } : {}), mergeable, ...(headSha ? { headSha } : {}), checks: tally, line };
}

/**
 * `wakePrStatus` for the watcher: each PR read at most once per `ttlMs` (a completed wake and the stalled one after
 * it share a read), bounded by `timeoutMs`; resolves null when it can't be read, never rejects.
 */
export function createWakePrStatusReader({ ttlMs = WAKE_PR_TTL_MS, timeoutMs = WAKE_PR_TIMEOUT_MS, now = Date.now } = {}, deps = {}) {
  const cache = new Map();
  return (url) => {
    const key = String(url ?? "").toLowerCase();
    const hit = cache.get(key);
    if (hit && now() - hit.atMs < ttlMs) return hit.promise;
    for (const [k, v] of cache) if (now() - v.atMs >= ttlMs) cache.delete(k);
    const promise = withTimeout(wakePrStatus(url, deps), timeoutMs, "PR status timed out").catch(() => {
      cache.delete(key);
      return null;
    });
    cache.set(key, { atMs: now(), promise });
    return promise;
  };
}
