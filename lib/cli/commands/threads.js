import { botThreads } from "../../state/thread-store.js";
import { HELD_STATES, readTakeovers } from "../../state/takeover-store.js";
import { findBackend, openWorker } from "../../backend/index.js";
import { redactSecrets } from "../../redact.js";
import { workerFor } from "../helpers.js";
import { botDisplayName } from "../../state/bots.js";
import { BUSY_RUN_STATUSES } from "../../wake/statuses.js";

/** At most this many busy threads get a `progress` line (one projection read each). */
export const PROGRESS_MAX = 8;
/** How long one thread's progress read may take before it is left out. */
export const PROGRESS_TIMEOUT_MS = 5000;

/**
 * A busy thread's `progress` (the backend's progress.of), or null: none, failed, or slower than
 * PROGRESS_TIMEOUT_MS. Not withTimeout: a slow read resolves to no line rather than failing the list, so it races
 * locally with the timer cleared in `finally`.
 */
async function progressOf(worker, threadId) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve()
        .then(() => worker.progress.of(threadId, { timeoutMs: PROGRESS_TIMEOUT_MS }))
        .catch(() => null),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), PROGRESS_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * What each busy thread is doing now (`progress`), so the bot needn't `read` each one to see how far it got: the
 * first PROGRESS_MAX busy, unsettled records whose backend `workerOf` has and has `progress` for, read at once
 * (claude and codex have none, so their sessions take no slot). Changes `records` in place.
 */
export async function addProgress(records, workerOf) {
  const busy = records.filter((t) => BUSY_RUN_STATUSES.has(t.status) && t.settled !== true && workerOf(t.backend)?.supports("progress")).slice(0, PROGRESS_MAX);
  await Promise.all(
    busy.map(async (t) => {
      const progress = await progressOf(workerOf(t.backend), t.threadId);
      if (progress) t.progress = progress;
    }),
  );
}

/** `snoozed: true` (and its wake time, when it has one) while the backend shows the thread snoozed; nothing otherwise. */
const snoozeFields = (t) => (t?.snoozed ? { snoozed: true, ...(t.snoozedUntil ? { snoozedUntil: t.snoozedUntil } : {}) } : {});

/** `threads [--bot <id>]`: every live thread, or the bot's own threads merged with their live state (and its display name). */
export async function run({ values }) {
  const botId = values.bot;
  const worker = workerFor(botId);
  if (!botId) {
    await worker.connect();
    const live = await worker.threads.list();
    return {
      ok: true,
      threads: live.map((t) => ({
        id: t.id,
        title: t.title,
        projectId: t.projectId,
        status: t.status,
        ...snoozeFields(t),
      })),
    };
  }
  const log = botThreads(botId);
  /** backend name -> its live threads by id: a record takes its live state from its own backend's list only. */
  const liveBy = new Map();
  /** backend name -> the worker its threads were listed through (their progress is read through it too) */
  const workers = new Map();
  const listInto = async (name, w) => {
    workers.set(name, w);
    await w.connect();
    const byId = new Map();
    for (const t of await w.threads.list({ archived: true })) if (!byId.has(t.id)) byId.set(t.id, t);
    liveBy.set(name, byId);
  };
  // Each record's live state comes from its own backend (a bot with no threads yet: the selected one). With
  // threads on one backend, a failed read fails the command, as it always did; with several, a backend that
  // can't be read leaves its threads unknown. A backend this install doesn't have leaves them unknown too.
  const names = log.length ? [...new Set(log.map((rec) => rec?.backend).filter(Boolean))] : [worker.backend];
  const warnings = [];
  for (const name of names) {
    const backend = name === worker.backend ? null : findBackend(name);
    if (name !== worker.backend && !backend?.threads) {
      warnings.push(
        backend
          ? `The "${name}" backend can't list threads: its threads show as unknown`
          : `The "${name}" backend is not one this grokbot-dispatcher has: its threads show as unknown`,
      );
      continue;
    }
    const w = backend ? openWorker({ bot: botId, backend }) : worker;
    if (names.length === 1) {
      await listInto(name, w);
      continue;
    }
    try {
      await listInto(name, w);
    } catch (e) {
      warnings.push(`The "${name}" backend's threads could not be read: ${redactSecrets(e?.message ?? String(e))}`);
    }
  }
  const takeovers = readTakeovers().threads;
  const merged = log.map((rec) => {
    const live = liveBy.get(rec?.backend)?.get(rec?.threadId);
    return {
      ...rec,
      status: live?.status ?? "unknown",
      liveTitle: live?.title ?? null,
      ...(live ? { settled: live.settled, archived: live.archived, ...snoozeFields(live) } : {}),
      // A CLI backend's session: the command that opens it live.
      ...(live?.open ? { open: live.open } : {}),
      ...(HELD_STATES.has(takeovers[rec.threadId]?.state) ? { takeover: takeovers[rec.threadId].state } : {}),
    };
  });
  await addProgress(merged, (backend) => workers.get(backend));
  return { ok: true, bot: botId, botName: botDisplayName(botId), threads: merged, ...(warnings.length ? { warnings } : {}) };
}
