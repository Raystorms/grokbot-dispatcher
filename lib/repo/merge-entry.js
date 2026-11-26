import { isPidAlive } from "../process-util.js";
import { redactStrict } from "../redact.js";
import { MERGE_STATUS, wakeReason } from "../wake/statuses.js";
import { repoOfUrl } from "./checks.js";

/**
 * What a queued merge's entry in `pending-merges.json` says, read without the file (lib/repo/merge-store.js): its key,
 * whose it is, which threads it belongs to, whether a claim on it is still live, and the `merge-result` wake it makes.
 */

/** How long a `delivering` claim from a live process is respected before assuming it hung. */
export const DELIVERING_STALE_MS = 2 * 60_000;
/** How long a `finishing` claim (settle + sync) from a live process is respected before taking over. */
export const FINISHING_STALE_MS = 5 * 60_000;
/** How long a `cli-merging` claim from a live `merge` command is respected before assuming PID reuse (dead PIDs recover immediately). */
export const CLI_MERGING_STALE_MS = 60 * 60_000;

const ERROR_MAX = 500;

/** An error as an entry or a wake keeps it: redacted and clipped. */
export const errText = (e) => redactStrict(String(e?.message ?? e)).slice(0, ERROR_MAX);
export const nowMs = (deps) => (deps.now ? deps.now() : Date.now());
export const iso = (deps) => new Date(nowMs(deps)).toISOString();
/** A queued merge's key in the queue file. */
export const keyOf = (repo, pr) => `${String(repo).toLowerCase()}#${pr}`;
export const botKey = (bot) => String(bot ?? "").toLowerCase();
export const sameBot = (a, b) => botKey(a) === botKey(b);
export const pidLive = (pid, deps) => Number.isInteger(pid) && pid > 0 && (deps.isPidAlive ?? isPidAlive)(pid, deps);
export const leaseFresh = (at, maxMs, deps) => {
  const ms = Date.parse(at ?? "");
  return Number.isFinite(ms) && nowMs(deps) - ms < maxMs;
};

/** `<owner/name>#<pr>` of a GitHub PR URL, or null. */
export function prKeyOfUrl(url) {
  const repo = repoOfUrl(url);
  const pr = Number(/\/pull\/(\d+)/i.exec(String(url ?? ""))?.[1]);
  return repo && Number.isInteger(pr) ? keyOf(repo, pr) : null;
}

/** Whether `entry` belongs to `(threadId, bot)` (its settled/owner threads, or its PR URL in `prUrls`). */
export function matchesThread(entry, threadId, bot, prUrls = []) {
  if (!entry || !sameBot(entry.bot, bot)) return false;
  if ((entry.threads ?? []).includes(threadId) || (entry.ownerThreads ?? []).includes(threadId)) return true;
  if (!entry.repo || !entry.pr || !prUrls?.length) return false;
  const targetKey = keyOf(entry.repo, entry.pr);
  return prUrls.some((u) => prKeyOfUrl(u) === targetKey);
}

/** A merge that ended because its head moved, its wake not delivered yet: --repin may replace it. */
export const movedOut = (e) => e?.stage === "done" && e.outcome?.reason === "head-moved";

/** The `merge-result` wake for a finished entry (lib/wake/statuses.js MERGE_STATUS). */
export function buildMergeWakePayload(e, at) {
  const o = e.outcome ?? {};
  return {
    bot: e.bot,
    threadId: e.threads?.[0] ?? null,
    title: null,
    projectId: null,
    status: MERGE_STATUS,
    reason: wakeReason(MERGE_STATUS),
    // Stable timestamp from when the merge reached `done`: retries and recoveries keep the same delivery id (openbot).
    at: e.doneAt ?? at,
    merge: {
      ...o,
      ...(e.baseUpdate && !o.baseUpdate ? { baseUpdate: e.baseUpdate } : {}),
      ...(e.rerun && !o.rerun ? { rerun: e.rerun } : {}),
      repo: e.repo,
      pr: e.pr,
      url: e.url ?? null,
      branch: e.branch,
      base: e.base,
      method: e.method,
      headSha: e.headSha,
      threads: e.threads ?? [],
    },
  };
}
