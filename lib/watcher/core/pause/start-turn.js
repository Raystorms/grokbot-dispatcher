import { isBusy } from "../../../wake/run-status.js";
import { START_LAND_MS } from "./phase.js";
import { HELD_BACK } from "./schedulers.js";

/**
 * Projection checks and start-turn reconciliation for a low-usage pause that starts a turn on an idle thread with
 * active background work (`p.startTurn` in lib/watcher/core/pause/actions.js). Pure (I/O via ctx.deps).
 */

const BLOCKING_RUN_STATUSES = new Set(["queued", "preparing", "starting", "running", "waiting"]);

/** The run in `projection` started by `messageId`, or null. */
export function findOwnStartRun(projection, messageId) {
  if (!messageId) return null;
  return (projection?.runs ?? []).find((r) => r?.id && r.userMessageId === messageId) ?? null;
}

/**
 * Validate against the fresher `projection` that an idle thread on `runId` still has active background work and has
 * not moved on or queued a follow-up since the shell snapshot (`live`).
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function projectionAllowsStart(projection, live, runId, { runOrdinal, hasBackgroundWork }) {
  const runs = Array.isArray(projection?.runs) ? projection.runs : [];
  if (runs.some((r) => r && BLOCKING_RUN_STATUSES.has(r.status))) return { ok: false, reason: "moved-on" };
  const thread = projection?.thread;
  if (thread?.latestRunId && runId && thread.latestRunId !== runId) return { ok: false, reason: "moved-on" };
  const base = runOrdinal(runId);
  if (base > 0 && runs.some((r) => r?.id && runOrdinal(r.id) > base)) return { ok: false, reason: "moved-on" };
  if (base === 0 && runs.length > 0 && runs.some((r) => r?.id === runId) && runs[runs.length - 1]?.id !== runId) {
    return { ok: false, reason: "moved-on" };
  }
  const current = runs.find((r) => r?.id === runId);
  if (current && current.status && current.status !== "completed") return { ok: false, reason: "ended-on-its-own" };
  if (thread && Object.hasOwn(thread, "pendingBackgroundTasks")) {
    if (!hasBackgroundWork?.({ ...live, ...thread })) return { ok: false, reason: "ended-on-its-own" };
  }
  return { ok: true };
}

/**
 * Pre-dispatch check for a `startTurn` ask (actions.js ask): adopts an already-landed run, drops when stale, or
 * holds back if the projection lags behind the snapshot. Returns `{ ok: true }`, `{ adopted: true }`,
 * `{ dropped: true }`, or `{ held: true }`.
 */
export function prepareStartTurnAsk({ deps, liveById, isoNow, drop, markAsked }, threadId, p, projection, mode, runOrdinal) {
  const own = findOwnStartRun(projection, p.messageId);
  if (own) {
    p.asked = "start";
    p.pauseRunId = own.id;
    p.adoptedAt = isoNow();
    delete p.retryAt;
    delete p.askExhaustedAt;
    markAsked(threadId, own.id);
    return { adopted: true };
  }
  const cur = liveById.get(threadId);
  if (!cur || isBusy(cur) || cur.latestRunId !== p.runId) return drop(threadId, p, "moved-on"), { dropped: true };
  if (cur.status !== "completed" || !deps.hasBackgroundWork?.(cur)) return drop(threadId, p, "ended-on-its-own"), { dropped: true };
  if (mode !== "idle") return { held: true };
  const check = projectionAllowsStart(projection, cur, p.runId, { runOrdinal, hasBackgroundWork: deps.hasBackgroundWork });
  if (!check.ok) return drop(threadId, p, check.reason), { dropped: true };
  return { ok: true };
}

/**
 * Reconcile a `startTurn` pause against the thread projection: adopt the run with `userMessageId === p.messageId`,
 * or drop once an unconfirmed send is stale / released or an acknowledged / exhausted send outlasts START_LAND_MS
 * (even when the projection read itself fails).
 */
export async function reconcileStartTurn(ctx, threadId, p, opts = {}) {
  const { deps, state, liveById, nowMs, isoNow, drop, markAsked } = ctx;
  if (state.pauses[threadId] !== p) return;
  const projection = await Promise.resolve(deps.fetchProjection(threadId)).catch(() => null);
  if (state.pauses[threadId] !== p) return;
  const cur = liveById.get(threadId);
  const since = Date.parse(p.askExhaustedAt ?? p.askedAt ?? "");
  const timedOut = Number.isFinite(since) && nowMs() - since >= START_LAND_MS;
  if (!projection) {
    if (timedOut) return drop(threadId, p, !p.asked ? "ask-failed" : cur?.latestRunId !== p.runId ? "moved-on" : "start-timeout");
    return HELD_BACK;
  }
  const own = findOwnStartRun(projection, p.messageId);
  if (own) {
    p.asked = "start";
    p.pauseRunId = own.id;
    p.adoptedAt = isoNow();
    delete p.retryAt;
    delete p.askExhaustedAt;
    markAsked(threadId, own.id);
    return;
  }
  if (!p.asked) {
    if (p.askExhaustedAt) return timedOut ? drop(threadId, p, "ask-failed") : HELD_BACK;
    if (opts.off) return drop(threadId, p, "off");
    if (!cur || isBusy(cur) || cur.latestRunId !== p.runId) return drop(threadId, p, "moved-on");
    if (cur.status !== "completed" || !deps.hasBackgroundWork?.(cur)) return drop(threadId, p, "ended-on-its-own");
    return HELD_BACK;
  }
  if (timedOut) return drop(threadId, p, cur?.latestRunId !== p.runId ? "moved-on" : "start-timeout");
  return HELD_BACK;
}
