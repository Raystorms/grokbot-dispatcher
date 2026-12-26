import { modelToggles } from "../../model-toggles.js";
import { botThreads } from "../../state/thread-store.js";
import { HELD_STATES, readTakeovers } from "../../state/takeover-store.js";
import { findBackend, openWorker } from "../../backend/index.js";
import { redactedError } from "../../redact.js";
import { workerFor } from "../helpers.js";
import { botDisplayName } from "../../state/bots.js";
import { BUSY_RUN_STATUSES } from "../../wake/run-status.js";
import { carriedSnoozeFields } from "../../thread-snooze.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `threads [--bot <id>] [--active] [--compact]
     --active: only threads neither settled nor archived. --compact: one short row each, its id
     first (what --thread takes), then title, status and only what marks it out (branch, group,
     takeover, snoozed, settled, a busy thread's current step).`;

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

/**
 * `--active`: a thread still open, neither settled nor archived (live, as the backend shows it, and not in the
 * thread store's Settled: a settled thread the user reopened stays settled for the bot).
 */
export const isActiveThread = (t) => t.settled !== true && t.archived !== true && t.state !== "settled";

/**
 * `--compact`: one short row per thread, its `id` first (the value `--thread` takes), then its title and status, and
 * only what marks it out: branch, group, takeover, snoozed, settled or archived, and a busy thread's current step.
 */
export function compactThread(t) {
  return {
    id: t.threadId ?? t.id,
    title: t.liveTitle ?? t.title ?? null,
    status: t.status,
    ...(t.branch ? { branch: t.branch } : {}),
    ...(t.group ? { group: t.group } : {}),
    ...(t.takeover ? { takeover: t.takeover } : {}),
    ...(t.snoozed ? { snoozed: true } : {}),
    ...(t.settled === true || t.state === "settled" ? { settled: true } : {}),
    ...(t.archived === true ? { archived: true } : {}),
    ...(t.progress?.step?.title ? { step: t.progress.step.title } : {}),
  };
}

/**
 * `threads [--bot <id>] [--active] [--compact]`: every live thread, or the bot's own threads merged with their live
 * state (and its display name). `--active` keeps the open ones (isActiveThread); `--compact` gives each as
 * compactThread does.
 */
export async function run({ values, flags = {} }) {
  const botId = values.bot;
  const worker = workerFor(botId);
  const keep = flags.active ? isActiveThread : () => true;
  if (!botId) {
    await worker.connect();
    const live = await worker.threads.list();
    return {
      ok: true,
      threads: live.filter(keep).map((t) => {
        const row = { id: t.id, title: t.title, projectId: t.projectId, status: t.status, ...modelToggles(t), ...carriedSnoozeFields(t) };
        return flags.compact ? compactThread({ ...row, settled: t.settled, archived: t.archived }) : row;
      }),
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
      warnings.push(`The "${name}" backend's threads could not be read: ${redactedError(e)}`);
    }
  }
  const takeovers = readTakeovers().threads;
  const merged = log.map((rec) => {
    const live = liveBy.get(rec?.backend)?.get(rec?.threadId);
    return {
      ...rec,
      status: live?.status ?? "unknown",
      liveTitle: live?.title ?? null,
      ...(live ? { settled: live.settled, archived: live.archived, ...modelToggles(live), ...carriedSnoozeFields(live) } : {}),
      // A CLI backend's session: the command that opens it live.
      ...(live?.open ? { open: live.open } : {}),
      ...(HELD_STATES.has(takeovers[rec.threadId]?.state) ? { takeover: takeovers[rec.threadId].state } : {}),
    };
  });
  const shown = merged.filter(keep);
  await addProgress(shown, (backend) => workers.get(backend));
  return { ok: true, bot: botId, botName: botDisplayName(botId), threads: flags.compact ? shown.map(compactThread) : shown, ...(warnings.length ? { warnings } : {}) };
}
