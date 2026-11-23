import { redactSecrets } from "../../redact.js";
import { providerKey } from "./usage.js";

/**
 * `context.of` on T3 (lib/backend/index.js, lib/context-guard.js), from the thread's projection: the provider thread
 * of its latest run (the conversation a follow-up continues), its context size as T3 reports it
 * (`providerThreads[].contextUsage.usedTokens`), else estimated from its last provider turn's token usage, and its last
 * model activity (its provider turns' start, end and usage times). No turn is started: it is one read. A run going or
 * queued counts as warm; after a compaction the size is what it left (else unknown).
 */

/** Runs that keep the thread going: one running, or one queued to run in it (the queued one continues it anyway). */
const LIVE_RUN_STATUSES = new Set(["preparing", "starting", "running", "waiting", "queued"]);

const timeMs = (v) => {
  const t = Date.parse(v ?? "");
  return Number.isFinite(t) ? t : null;
};

const count = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);

/**
 * The context size a turn's token usage suggests: what it reports as used, else what went in and came out. T3's
 * provider-turn usage is the turn's last model call (its `usedTokens` is that call's context, not a sum over the
 * turn's calls), and it counts cached input inside `inputTokens`, so the larger of the two is what went in (never their
 * sum). Both as seen on a live T3 projection.
 */
export function estimateFromUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  const used = count(usage.usedTokens);
  if (used) return used;
  const input = Math.max(count(usage.inputTokens) ?? 0, count(usage.cachedInputTokens) ?? 0);
  const sum = input + (count(usage.outputTokens) ?? 0);
  return sum > 0 ? sum : null;
}

const latestBy = (list, key) => list.reduce((best, x) => (best === null || key(x) > key(best) ? x : best), null);

/**
 * The newest finished compaction, from the thread's items (`turnItems`, where the rest of the T3 code reads them, and
 * the visible ones): when it ended and the context it left (`afterTokenCount`), or null.
 */
function lastCompaction(projection) {
  const items = [...(projection?.turnItems ?? []), ...(projection?.visibleTurnItems ?? []).map((v) => v?.item)];
  let best = null;
  for (const item of items) {
    if (item?.type !== "compaction") continue;
    const atMs = timeMs(item.completedAt) ?? (item.status === "completed" ? timeMs(item.updatedAt) : null);
    if (atMs !== null && (best === null || atMs > best.atMs)) best = { atMs, after: count(item.afterTokenCount) };
  }
  return best;
}

/** First user message and last assistant message with text, from the projection's visible items (redacted). */
function endsOf(projection) {
  let firstPrompt = null;
  let lastReply = null;
  for (const v of projection?.visibleTurnItems ?? []) {
    const item = v?.item;
    const text = typeof item?.text === "string" ? item.text.trim() : "";
    if (!text) continue;
    if (item.type === "user_message" && firstPrompt === null) firstPrompt = text;
    else if (item.type === "assistant_message") lastReply = text;
  }
  return { firstPrompt: firstPrompt === null ? null : redactSecrets(firstPrompt), lastReply: lastReply === null ? null : redactSecrets(lastReply) };
}

/** `context.of`'s answer for a thread projection (`detail.projection`, or the projection itself). */
export function contextOfProjection(detail) {
  if (detail === null || detail === undefined) return null;
  const projection = detail?.projection ?? detail;
  if (!projection || typeof projection !== "object") return null;
  const runs = Array.isArray(projection.runs) ? projection.runs : [];
  const latestRun = latestBy(runs, (r) => r?.ordinal ?? 0);
  const providerThreads = Array.isArray(projection.providerThreads) ? projection.providerThreads : [];
  // The conversation a follow-up continues: the thread's active one (as resolveThreadProvider, thread-compact.js, takes
  // it; a model change sets it), else the latest run's, else the one updated last.
  const byId = (id) => (id ? providerThreads.find((p) => p?.id === id) : null) ?? null;
  const providerThread =
    byId(projection.thread?.activeProviderThreadId) ?? byId(latestRun?.providerThreadId) ?? latestBy(providerThreads, (p) => timeMs(p?.updatedAt) ?? 0);
  const turns = (Array.isArray(projection.providerTurns) ? projection.providerTurns : []).filter(
    (t) => t && (!providerThread || t.providerThreadId === providerThread.id),
  );
  // A latest run that starts a new provider conversation (freshContext) and has none yet: the next turn starts from nothing.
  const fresh = latestRun?.freshContext === true && !latestRun.providerThreadId;

  let lastMs = null;
  for (const t of turns) {
    for (const v of [t.completedAt, t.startedAt, t.tokenUsage?.updatedAt]) {
      const ms = timeMs(v);
      if (ms !== null && (lastMs === null || ms > lastMs)) lastMs = ms;
    }
  }
  if (lastMs === null && latestRun) lastMs = timeMs(latestRun.completedAt) ?? timeMs(latestRun.startedAt);

  const reported = count(providerThread?.contextUsage?.usedTokens);
  const lastTurn = latestBy(
    turns.filter((t) => t.tokenUsage),
    (t) => t.ordinal ?? 0,
  );
  // A compaction that ended once that turn had started (the compaction's own call among them) is the last word on the
  // size: what it left (`afterTokenCount`), else unknown. Not the turn's usage, nor a reported size that may predate it.
  const compaction = lastCompaction(projection);
  const turnStartMs = lastTurn ? (timeMs(lastTurn.startedAt) ?? timeMs(lastTurn.completedAt) ?? timeMs(lastTurn.tokenUsage?.updatedAt) ?? 0) : 0;
  const compacted = compaction !== null && compaction.atMs >= turnStartMs;
  let tokens;
  let tokensFrom;
  if (fresh) [tokens, tokensFrom] = [null, null];
  else if (compacted) [tokens, tokensFrom] = [compaction.after, compaction.after === null ? null : "estimate"];
  else if (reported !== null) [tokens, tokensFrom] = [reported, "reported"];
  else {
    tokens = estimateFromUsage(lastTurn?.tokenUsage);
    tokensFrom = tokens === null ? null : "estimate";
  }
  return {
    provider: providerKey(providerThread?.driver) ?? null,
    active: runs.some((r) => LIVE_RUN_STATUSES.has(r?.status)),
    lastActivityAt: lastMs !== null ? new Date(lastMs).toISOString() : null,
    tokens,
    tokensFrom,
    ...endsOf(projection),
  };
}
