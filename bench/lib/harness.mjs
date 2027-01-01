import { createHash } from "node:crypto";
import path from "node:path";
import { cleanEnv, run } from "./proc.mjs";
import { readHarnessSession } from "../../lib/state/harness-sessions.js";
import { readRulesFile, REPO_RULES } from "../../lib/harness/rules-file.js";
import { BENCH, RULES } from "./suite.mjs";

const DISPATCHER = path.join(BENCH, "..", "bin", "grokbot-dispatcher.mjs");

/** The benchmark's own bot: always the same agent ID (made from its name, as IDs are UUIDs), with no webhook, so its threads wake nobody. */
const BOT = (() => {
  const hex = createHash("sha256").update("grokbot-dispatcher bench").digest("hex");
  return [hex.slice(0, 8), hex.slice(8, 12), `4${hex.slice(13, 16)}`, `8${hex.slice(17, 20)}`, hex.slice(20, 32)].join("-");
})();

/** One dispatcher command: its JSON output (`ok: false` with the error for one that printed none). */
export async function dispatcher(args, { input, timeoutMs = 120_000 } = {}) {
  const result = await run(process.execPath, [DISPATCHER, ...args], { input, timeoutMs, env: { ...cleanEnv(), GROKBOT_DISPATCHER_BACKEND: "t3" } });
  try {
    return JSON.parse(result.stdout);
  } catch {
    return { ok: false, error: result.timedOut ? "timeout" : result.stderr.trim().slice(-400) };
  }
}

const BUSY_RUNS = new Set(["preparing", "starting", "running", "waiting", "queued"]);
const BUSY_HELPERS = new Set(["pending", "running", "waiting"]);

/** Whether a thread still has a run or a helper going: one whose helper ends later goes on with another run. */
export const isBusy = ({ runs = [], subagents = [] }) => runs.some((r) => BUSY_RUNS.has(r.status)) || subagents.some((s) => BUSY_HELPERS.has(s.status));

const projectionOf = async (threadId) => {
  const out = await dispatcher(["thread", threadId]);
  if (!out.ok) throw new Error(`Could not read the thread: ${out.error}`);
  return out.snapshot.projection ?? out.snapshot;
};

/** The provider sessions behind a thread and the threads it delegated to. */
async function sessionsOf(projection) {
  const own = projection.providerThreads
    .filter((thread) => thread.nativeThreadRef?.nativeId)
    .map((thread) => ({ provider: thread.driver === "claudeAgent" ? "claude" : thread.driver, id: thread.nativeThreadRef.nativeId }));
  const children = (projection.subagents ?? []).map((helper) => helper.childThreadId).filter(Boolean);
  const nested = await Promise.all(children.map(async (id) => sessionsOf(await projectionOf(id))));
  return [...own, ...nested.flat()];
}

/** T3's project for a side's repo, registered the first time. */
export async function ensureProject(repo, title) {
  const out = await dispatcher(["project", "add", "--bot", BOT, "--bot-name", "Bench", "--path", repo, "--title", title]);
  if (!out.ok) throw new Error(`T3 project: ${out.error}`);
}

const launchArgs = ({ provider, instance, model, effort, repo, branch, timeoutMs }) => [
  "launch", "--bot", BOT, "--bot-name", "Bench", "--project", repo, "--instance", instance, "--model", model, "--effort", effort,
  "--title", `${provider} ${branch}`, "--worktree", "--repo-path", repo, "--branch", branch, "--review", "off", "--no-pause",
  "--runtime", "full-access", "--allow-full-access", "--prompt", "-", "--wait", "--timeout", String(Math.round(timeoutMs / 1000)),
];

/** Root session only. Count fixture texts separately so an older hook without a byte counter still gives evidence. */
export function routedContext(sessionId) {
  const { shown = {}, waiting = [], contextBytes = null } = readHarnessSession({ sessionId });
  const keys = new Set(Object.keys(shown).map((key) => key.split("@")[0]));
  const { rules } = readRulesFile(path.join(RULES, REPO_RULES));
  const delivered = rules.filter((rule) => keys.has(`repo/${rule.id}`) && !waiting.includes(rule.text));
  const bytes = (entries) => entries.reduce((sum, rule) => sum + Buffer.byteLength(rule.text), 0);
  return { contextBytes, ruleBytes: bytes(delivered), allRuleBytes: bytes(rules), rules: delivered.map((rule) => rule.id) };
}

/** Resolve aliases once for both sides using the same validation as the actual launch. */
export async function checkLaunch(options) {
  const out = await dispatcher([...launchArgs(options), "--dry-run"], { input: options.prompt });
  return out.ok ? { model: out.model ?? options.model, problems: [] } : { problems: [out.error, ...(out.problems ?? []).map((problem) => problem.error)] };
}

/**
 * One run through the dispatcher, as a bot launches it: a new thread in a new worktree, waited for. `agentMs` is the
 * part from T3 taking the prompt to the end of the thread's last run; the rest of the wall time is the harness's own.
 */
export async function runHarness(options) {
  const { timeoutMs } = options;
  const started = Date.now();
  const deadline = started + timeoutMs;
  const out = await dispatcher(launchArgs(options), { input: options.prompt, timeoutMs: timeoutMs + 60_000 });
  if (!out.ok || !out.threadId) {
    process.stderr.write(`launch failed: ${out.error ?? JSON.stringify(out).slice(0, 400)}\n`);
    return { error: out.held ? "held-for-usage" : "launch-failed", sessions: [] };
  }
  let ended = Date.now(); // before the look for helpers still going, which is the benchmark's own time
  const done = { threadId: out.threadId, dir: out.workspaceStrategy?.worktreePath };
  let projection = await projectionOf(out.threadId);
  const asks = () => projection.runtimeRequests?.some((request) => request.status === "pending");
  while (isBusy(projection) && !asks() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    projection = await projectionOf(out.threadId);
    ended = Date.now();
  }
  const stuck = isBusy(projection);
  if (stuck) await dispatcher(["interrupt", "--bot", BOT, "--thread", out.threadId]);
  const runs = [...projection.runs].sort((a, b) => a.ordinal - b.ordinal);
  const last = runs.at(-1);
  const requested = Date.parse(runs[0]?.requestedAt);
  const agentMs = last?.completedAt ? Date.parse(last.completedAt) - requested : null;
  const beforeMs = Number.isFinite(requested) ? requested - started : null;
  const afterMs = last?.completedAt ? ended - Date.parse(last.completedAt) : null;
  const error = stuck ? (asks() ? "asked-a-question" : "timeout") : last?.status === "completed" ? null : "turn-failed";
  const sessions = await sessionsOf(projection);
  const root = projection.providerThreads.find((thread) => thread.nativeThreadRef?.nativeId);
  const context = routedContext(root?.nativeThreadRef.nativeId);
  return { ...done, ended, agentMs, beforeMs, afterMs, context, error: error ?? (context.rules.length ? null : "no-routed-rules"), sessions };
}

/** Settle a run's thread, so it leaves T3's list of open ones. */
export const settle = (threadId) => dispatcher(["settle", "--bot", BOT, "--thread", threadId]);
