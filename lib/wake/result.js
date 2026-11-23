import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { redactStrict } from "../redact.js";
import { IDLE_UNSETTLED_STATUS, JOB_RUNNING_STATUS, LIMIT_STATUS, PAUSED_STATUS, STALLED_STATUS, TERMINAL_RUN_STATUSES, wakeReason } from "./statuses.js";
import { approvalTexts, riskHint } from "./risk-hint.js";

/**
 * The `result` block of a completed, stalled, job-running, idle-unsettled or error wake, so the bot needn't `read`
 * first: the run's last assistant message (redacted, cut), PR URLs, branch, latest commit, diff stats, and (added by
 * the watcher, lib/watcher/core/wake-blocks.js) `pr`, the first PR's one-line status. Bounded
 * in size; no keys, URLs with queries, or thread content beyond that one message.
 */

/**
 * Final reports fit whole: a cut message makes the bot spend a `read` on the thread (`readNeeded`, lib/wake/hints.js)
 * to get the same text, and the webhook takes the whole body, so this is only a guard against a runaway message.
 */
export const RESULT_TEXT_MAX = 32_000;
/** Serialized UTF-8 bytes, the runaway guard: 32000 characters of CJK are 96 KB; control characters escape to 6 bytes each. */
export const RESULT_TEXT_MAX_BYTES = 96_000;
export const RESULT_PR_MAX = 5;
export const RESULT_ERROR_MAX = 500;
const URL_MAX = 300;
const BRANCH_MAX = 200;

const GITHUB_PR_RE = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/g;

/** Redaction runs on this much (a little past the cut, so a secret straddling it still matches), never the whole text. */
const REDACT_WINDOW = RESULT_TEXT_MAX + 256;

/** The strict redactor wakes use (lib/redact.js). */
export const redactResultText = (text) => redactStrict(String(text ?? ""));

/** Wakes that carry a result block. */
export function wantsResult(status) {
  return status === STALLED_STATUS || status === IDLE_UNSETTLED_STATUS || status === JOB_RUNNING_STATUS || status === LIMIT_STATUS || status === PAUSED_STATUS || TERMINAL_RUN_STATUSES.has(status);
}

/** Cut to `max` characters and `maxBytes` serialized (JSON, UTF-8) bytes, without splitting a surrogate pair. */
export function cutText(text, max = RESULT_TEXT_MAX, maxBytes = RESULT_TEXT_MAX_BYTES) {
  let s = String(text ?? "");
  let truncated = false;
  if (s.length > max) {
    s = s.slice(0, max);
    truncated = true;
  }
  // Measured as serialized (JSON escapes a control character to 6 bytes), the size that is sent.
  while (Buffer.byteLength(JSON.stringify(s), "utf8") - 2 > maxBytes) {
    s = s.slice(0, Math.floor(s.length * 0.9));
    truncated = true;
  }
  if (truncated && /[\uD800-\uDBFF]$/.test(s)) s = s.slice(0, -1);
  return { text: s, truncated };
}

/** The last assistant message of `runId` (of the whole thread when no run is given). */
export function lastAssistantMessage(projection, runId) {
  const items = (projection?.visibleTurnItems ?? []).map((v) => v?.item).filter((i) => i?.type === "assistant_message");
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (runId && item.runId !== runId) continue;
    if (String(item.text ?? "").trim()) return item;
  }
  return null;
}

function cleanUrl(u) {
  if (typeof u !== "string") return null;
  try {
    const url = new URL(u);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    // Only the path: a query or fragment could carry a token.
    const out = `${url.origin}${url.pathname}`;
    return out.length <= URL_MAX ? out : null;
  } catch {
    return null;
  }
}

/** PRs linked to the thread in T3 first, then GitHub PR links in the message; deduped, at most RESULT_PR_MAX. */
export function pullRequestUrls(shellThread, text) {
  const out = [];
  // Stops at the cap: a message with thousands of links must not cost a scan per link.
  const add = (u) => {
    if (out.length >= RESULT_PR_MAX) return;
    const c = cleanUrl(u);
    if (c && !out.some((x) => x.toLowerCase() === c.toLowerCase())) out.push(c);
  };
  for (const pr of shellThread?.pullRequests ?? []) add(pr?.url);
  add(shellThread?.linkedPullRequest?.url);
  add(shellThread?.branchPullRequest?.url);
  for (const m of String(text ?? "").matchAll(GITHUB_PR_RE)) {
    if (out.length >= RESULT_PR_MAX) break;
    add(m[0]);
  }
  return out;
}

/** The run's changes from its checkpoint (T3 records per-file additions/deletions), or null. */
export function runDiffStat(projection, runId) {
  if (!runId) return null;
  const cps = (projection?.checkpoints ?? []).filter((c) => c?.runId === runId && Array.isArray(c.files));
  const cp = cps[cps.length - 1];
  if (!cp) return null;
  let additions = 0;
  let deletions = 0;
  for (const f of cp.files) {
    additions += Number.isFinite(f?.additions) ? f.additions : 0;
    deletions += Number.isFinite(f?.deletions) ? f.deletions : 0;
  }
  return { files: cp.files.length, additions, deletions };
}

function errorText(lastError) {
  const raw = typeof lastError === "string" ? lastError : typeof lastError?.message === "string" ? lastError.message : null;
  if (!raw?.trim()) return null;
  return cutText(redactResultText(raw.slice(0, 4 * RESULT_ERROR_MAX).replace(/\s+/g, " ").trim()), RESULT_ERROR_MAX).text;
}

/**
 * The run did nothing but compact the thread (a `/compact` the bot sent): T3 shows a `compaction` turn item for it
 * and no assistant message. A compaction the provider ran in the middle of a turn has that turn's messages.
 */
export function isCompactionRun(projection, runId) {
  if (!projection || !runId) return false;
  const items = [...(projection.turnItems ?? []), ...(projection.visibleTurnItems ?? []).map((v) => v?.item)].filter((i) => i?.runId === runId);
  return items.some((i) => i.type === "compaction") && !items.some((i) => i.type === "assistant_message");
}

/** Turn items that are no step of the turn: what the agent thought, messages, and T3's own `checkpoint` bookkeeping item. */
const NOT_STEPS = new Set(["assistant_message", "user_message", "reasoning", "thinking", "redacted_thinking", "compaction", "checkpoint"]);

/**
 * The run ended mid-step: a `completed` turn whose last step (a command, a fetch, a tool call, a file change) has no
 * assistant message after it, or whose last message is empty, so it has no result of its own (a provider that ends the
 * turn mid-fetch or mid-check, as Antigravity sometimes does). Read from the turn's own items, never from message text.
 * A run with no items at all, one that only compacted the thread, or a projection that can't say: false.
 */
export function endedMidStep(projection, runId) {
  if (!projection || !runId || isCompactionRun(projection, runId)) return false;
  // An empty message says nothing: the step before it is still the turn's last word.
  const message = (i) => i.type === "assistant_message" && String(i.text ?? "").trim() !== "";
  const items = (projection.visibleTurnItems ?? []).map((v) => v?.item).filter((i) => i?.runId === runId && (message(i) || !NOT_STEPS.has(i.type)));
  const last = items.at(-1);
  return Boolean(last) && !message(last);
}

/** The thread's active proposed plan (T3's `plans`: `kind: "proposed_plan"`, `status: "active"`, its `markdown`), the newest; else null. */
export function activePlan(projection) {
  const plans = (projection?.plans ?? []).filter((p) => p?.kind === "proposed_plan" && p.status === "active" && typeof p.markdown === "string" && p.markdown.trim());
  return plans.at(-1) ?? null;
}

/**
 * A run end folded into a later wake (`foldedEnds`, lib/watcher/core/folds.js) carries its own last message up to this
 * many characters (redacted, `truncated` when cut): most earlier turns' results fit, so the bot needn't `read` them.
 */
export const FOLDED_TEXT_MAX = 4000;

/**
 * The last message of the run a folded end is about, as `foldedEnds` carries it (`{ text, truncated, chars, at }`), or
 * null when it has none to give: a run that never started, a compaction, a limit or pause notice, or no message of
 * the run in the projection.
 */
export function foldedMessage(projection, entry) {
  if (!projection || !entry?.runId || entry.unstarted || entry.compaction || entry.status === LIMIT_STATUS || entry.status === PAUSED_STATUS) return null;
  const message = lastAssistantMessage(projection, entry.runId);
  if (!message) return null;
  const raw = String(message.text).trim();
  const window = raw.slice(0, FOLDED_TEXT_MAX + 256);
  const cut = cutText(redactResultText(window), FOLDED_TEXT_MAX);
  return {
    text: cut.text,
    truncated: cut.truncated || window.length < raw.length || message.truncated === true,
    chars: raw.length,
    at: message.completedAt ?? message.updatedAt ?? null,
  };
}

/**
 * Pure builder. `projection` may be null (could not be read): the block then has only what the shell
 * knows, plus `partial: true`. A completed turn that proposes a plan carries it (`plan`: its text, redacted and cut
 * like the message, `truncated` when cut), so the bot can approve or revise it without a `read`.
 */
export function buildWakeResult({ status, shellThread, projection, runId, commit }) {
  // A stall is about the thread (its latest run may be a queued one with nothing written yet), and so
  // are a job still running and a day-old idle thread.
  const aboutThread = status === STALLED_STATUS || status === JOB_RUNNING_STATUS || status === IDLE_UNSETTLED_STATUS;
  const message = projection
    ? (lastAssistantMessage(projection, runId) ?? (aboutThread ? lastAssistantMessage(projection, null) : null))
    : null;
  const rawText = message ? String(message.text).trim() : "";
  const window = rawText.slice(0, REDACT_WINDOW);
  const cut = cutText(redactResultText(window));
  const { text } = cut;
  // A session backend may have cut the message before it got here (lib/sessions/hook-events.js).
  const truncated = cut.truncated || window.length < rawText.length || message?.truncated === true;
  // A branch name is free text too ("fix/token=..."): redacted like the message, then cut.
  const branch =
    typeof shellThread?.branch === "string" && shellThread.branch
      ? cutText(redactResultText(shellThread.branch.slice(0, BRANCH_MAX)), BRANCH_MAX).text
      : null;
  const diff = projection ? runDiffStat(projection, runId) : null;
  const error = status === "completed" || status === PAUSED_STATUS || aboutThread ? null : errorText(shellThread?.lastError);
  const plan = status === "completed" ? activePlan(projection) : null;
  const planRaw = plan ? plan.markdown.trim() : "";
  const planCut = plan ? cutText(redactResultText(planRaw.slice(0, REDACT_WINDOW))) : null;
  return {
    reason: wakeReason(status),
    // An idle thread's key names no run when it never had one.
    runId: runId && runId !== "none" ? runId : null,
    lastMessage: message ? { text, truncated, chars: rawText.length, at: message.completedAt ?? message.updatedAt ?? null } : null,
    prUrls: pullRequestUrls(shellThread, rawText),
    branch,
    commit: typeof commit === "string" && /^[0-9a-f]{7,64}$/i.test(commit) ? commit.toLowerCase() : null,
    ...(diff ? { diff } : {}),
    ...(error ? { error } : {}),
    ...(planCut ? { plan: { text: planCut.text, truncated: planCut.truncated || planRaw.length > REDACT_WINDOW } } : {}),
    ...(isCompactionRun(projection, runId) ? { compaction: true } : {}),
    ...(projection ? {} : { partial: true }),
  };
}

const APPROVAL_DETAIL_MAX = 300;
const ANSWER_IN_MAX = 200;

/**
 * The `approval` block of an approval wake: the request's kind, what it is about (the approval's prompt,
 * redacted, one line, cut to 300 characters; `truncated` when cut) and a coarse risk hint (lib/wake/risk-hint.js).
 * `needs` says who decides: `bot` (its `approve`, with the `decisions` it may give), or `user` when the bot can't answer it (`answerable: false`: the
 * backend takes no answers from grokbot-dispatcher, e.g. a Claude Code session, or T3 says the request can't be
 * answered), with `answerIn`, where the user answers, when the backend says. `projection` may be null (could not
 * be read): then only the kind and a hint from it (`partial: true`).
 * @param {{ projection: object | null, requestId: string, kind?: string | null, answerable?: boolean }} args
 *   `answerable`: false when the thread's backend takes no answers
 */
export function approvalBlock({ projection, requestId, kind, answerable = true }) {
  const request = projection ? (projection.runtimeRequests ?? []).find((r) => r?.id === requestId) : null;
  const k = request?.kind ?? kind ?? null;
  const texts = request ? approvalTexts(projection, request) : [];
  // The prompt, then what it is about (the command or file) when the prompt doesn't already say it: a generic
  // "Allow this command?" must not hide the command.
  const parts = [];
  for (const t of texts) {
    const one = t.slice(0, 4 * APPROVAL_DETAIL_MAX).replace(/\s+/g, " ").trim();
    if (one && !parts.some((p) => p.includes(one))) parts.push(one);
  }
  const whole = parts.join(" | ");
  const first = whole.slice(0, 4 * APPROVAL_DETAIL_MAX);
  const cut = first ? cutText(redactResultText(first), APPROVAL_DETAIL_MAX) : null;
  const detail = cut?.text || null;
  const userOnly = answerable === false || request?.answerable === false || request?.responseCapability?.type === "not_resumable";
  const answerIn = userOnly && typeof request?.answerIn === "string" && request.answerIn ? cutText(redactResultText(request.answerIn), ANSWER_IN_MAX).text : null;
  return {
    kind: k,
    ...(detail ? { detail } : {}),
    ...(detail && (cut.truncated || whole.length > first.length || texts.some((t) => t.length > 4 * APPROVAL_DETAIL_MAX)) ? { truncated: true } : {}),
    ...riskHint({ kind: k, text: texts }),
    answerable: !userOnly,
    needs: userOnly ? "user" : "bot",
    // What `approve --decision` takes, as `read` lists them (the request's own options, else T3's four).
    ...(userOnly ? {} : { decisions: approvalDecisions(projection, requestId) }),
    ...(answerIn ? { answerIn } : {}),
    ...(projection ? {} : { partial: true }),
  };
}

const DEFAULT_DECISIONS = Object.freeze(["accept", "acceptForSession", "decline", "cancel"]);

/** The decisions an approval request offers: its approval turn item's options, else the default four (as `read` shows them). */
function approvalDecisions(projection, requestId) {
  const item = (projection?.turnItems ?? []).find((it) => it?.requestId === requestId && it.type === "approval_request");
  const offered = (Array.isArray(item?.options) ? item.options : [])
    .map((o) => o?.decision)
    .filter((d) => typeof d === "string" && /^[A-Za-z][\w-]{0,39}$/.test(d))
    .slice(0, 8);
  return offered.length ? offered : [...DEFAULT_DECISIONS];
}

/**
 * Far past what a real question carries (Claude Code and Codex ask at most a few questions of a few options), so one
 * is never cut: only a runaway request is.
 */
export const QUESTION_MAX = 10;
export const QUESTION_TEXT_MAX = 2000;
export const OPTION_MAX = 20;
export const OPTION_TEXT_MAX = 300;
export const OPTION_DESCRIPTION_MAX = 600;

/**
 * The `question` block of a question wake, so the bot can `answer` without reading the thread first: the request's
 * questions (at most QUESTION_MAX; each with its id, header, text and up to OPTION_MAX options, `{ label, description? }`, redacted and
 * cut; `truncated` when anything was left out or cut). `projection` may be null (could not be read), or show no questions for the
 * request: then `{ questions: [], partial: true }`.
 */
export function questionBlock({ projection, requestId }) {
  const item = projection ? (projection.turnItems ?? []).find((it) => it?.requestId === requestId && it.type === "user_input_request") : null;
  const raw = Array.isArray(item?.questions) ? item.questions : [];
  let truncated = raw.length > QUESTION_MAX;
  const clip = (v, max) => {
    if (typeof v !== "string" || !v.trim()) return null;
    const c = cutText(redactResultText(v.slice(0, 4 * max).trim()), max);
    if (c.truncated || v.trim().length > 4 * max) truncated = true;
    return c.text;
  };
  const questions = raw.slice(0, QUESTION_MAX).map((q) => {
    const options = Array.isArray(q?.options) ? q.options : [];
    if (options.length > OPTION_MAX) truncated = true;
    const id = clip(q?.id, OPTION_TEXT_MAX);
    const header = clip(q?.header, OPTION_TEXT_MAX);
    // Each option's label (what `answer` takes) and its description, which may be what tells the options apart.
    const labels = options
      .slice(0, OPTION_MAX)
      .map((o) => {
        const label = clip(typeof o === "string" ? o : o?.label, OPTION_TEXT_MAX);
        const description = typeof o === "string" ? null : clip(o?.description, OPTION_DESCRIPTION_MAX);
        return label ? { label, ...(description ? { description } : {}) } : null;
      })
      .filter(Boolean);
    return {
      ...(id ? { id } : {}),
      ...(header ? { header } : {}),
      question: clip(q?.question, QUESTION_TEXT_MAX),
      ...(labels.length ? { options: labels } : {}),
      ...(q?.multiSelect ? { multiSelect: true } : {}),
    };
  });
  return {
    questions,
    ...(truncated ? { truncated: true } : {}),
    ...(questions.length ? {} : { partial: true }),
  };
}

/**
 * Tip of the thread's branch in its worktree (HEAD when the branch is unknown), or null. Async with a
 * short timeout: the watcher must not block on git.
 */
export function headCommit({ worktreePath, branch }, deps = {}) {
  const run = deps.execFile ?? execFile;
  return new Promise((resolve) => {
    if (!worktreePath || !(deps.existsSync ?? existsSync)(worktreePath)) return resolve(null);
    const ref = branch ? `refs/heads/${branch}^{commit}` : "HEAD";
    try {
      run(
        "git",
        ["-C", worktreePath, "rev-parse", "--verify", "--quiet", ref],
        { timeout: deps.timeoutMs ?? 5000, windowsHide: true, encoding: "utf8" },
        (err, stdout) => {
          const sha = String(stdout ?? "").trim();
          resolve(!err && /^[0-9a-f]{7,64}$/i.test(sha) ? sha : null);
        },
      );
    } catch {
      resolve(null);
    }
  });
}
