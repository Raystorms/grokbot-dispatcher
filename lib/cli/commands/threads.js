import { readThreadLog } from "../../state/thread-log.js";
import { HELD_STATES, readTakeovers } from "../../state/takeover-store.js";
import { findBackend, openWorker } from "../../backend/index.js";
import { redactSecrets } from "../../redact.js";
import { workerFor } from "../helpers.js";

/** `threads [--bot <name>]`: every live thread, or the bot's own threads merged with their live state. */
export async function run({ values }) {
  const botName = values.bot;
  const worker = workerFor(botName);
  if (!botName) {
    await worker.connect();
    const live = await worker.threads.list();
    return {
      ok: true,
      threads: live.map((t) => ({
        id: t.id,
        title: t.title,
        projectId: t.projectId,
        status: t.status,
      })),
    };
  }
  const log = readThreadLog(botName);
  /** backend name -> its live threads by id: a record takes its live state from its own backend's list only. */
  const liveBy = new Map();
  const listInto = async (name, w) => {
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
    const w = backend ? openWorker({ bot: botName, backend }) : worker;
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
      ...(live ? { settled: live.settled, archived: live.archived } : {}),
      // A CLI backend's session: the command that opens it live.
      ...(live?.open ? { open: live.open } : {}),
      ...(HELD_STATES.has(takeovers[rec.threadId]?.state) ? { takeover: takeovers[rec.threadId].state } : {}),
    };
  });
  return { ok: true, bot: botName, threads: merged, ...(warnings.length ? { warnings } : {}) };
}
