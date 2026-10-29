import { readThreadLog } from "../../state/thread-log.js";
import { HELD_STATES, readTakeovers } from "../../state/takeover-store.js";
import { workerFor } from "../helpers.js";

/** `threads [--bot <name>]`: every live thread, or the bot's own threads merged with their live state. */
export async function run({ values }) {
  const botName = values.bot;
  const worker = workerFor(botName);
  await worker.connect();
  if (!botName) {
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
  const all = await worker.threads.list({ archived: true });
  const log = readThreadLog(botName);
  const byId = new Map(all.map((t) => [t.id, t]));
  const takeovers = readTakeovers().threads;
  const merged = log.map((rec) => {
    const live = byId.get(rec.threadId);
    return {
      ...rec,
      status: live?.status ?? "unknown",
      liveTitle: live?.title ?? null,
      ...(live ? { settled: live.settled, archived: live.archived } : {}),
      ...(HELD_STATES.has(takeovers[rec.threadId]?.state) ? { takeover: takeovers[rec.threadId].state } : {}),
    };
  });
  return { ok: true, bot: botName, threads: merged };
}
