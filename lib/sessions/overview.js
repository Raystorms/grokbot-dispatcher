import { findBackend, openWorker } from "../backend/index.js";
import { redactSecrets } from "../redact.js";
import { readNotifyConfig } from "../state/notify-config.js";
import { botThreads } from "../state/thread-store.js";
import { readBots } from "../state/bots.js";
import { HELD_STATES, readTakeovers } from "../state/takeover-store.js";
import { isBusy } from "../wake/statuses.js";

/**
 * Every bot-run thread or session across every backend this install has (the `sessions` command and the setup
 * page's Sessions section): each bot's threads in the thread store (`--bot`: one bot; left out, every configured bot,
 * `notify.json`'s), merged with their own backend's live state. Status and last activity come from
 * `events.snapshot()`, the same T3 shell-thread model the wake engine reads (so a CLI backend's sessions show the
 * same way T3's threads do); the exact command that opens a thread live comes from `threads.list()`'s `open`
 * (CLI backends only; T3 has none), and the link that opens it in the backend's desktop app from its `appLink`. Never throws: a backend that can't be read is named in `warnings` and its
 * threads show `status: "unknown"`.
 * @param {{ bot?: string, backend?: string, env?: object }} [opts] `backend` keeps only that backend's threads
 * @returns {Promise<{ rows: object[], warnings: string[] }>}
 */
export async function listSessionOverview({ bot, backend: backendFilter, env } = {}, deps = {}) {
  const readLog = deps.readThreads ?? botThreads;
  const readConfig = deps.readNotifyConfig ?? readNotifyConfig;
  const resolveBackend = deps.findBackend ?? findBackend;
  const makeWorker = deps.openWorker ?? openWorker;
  const bots = bot ? [bot] : Object.keys(readConfig(deps).bots ?? {});
  const takeovers = (deps.readTakeovers ?? readTakeovers)(deps).threads;
  const names = (deps.readBots ?? readBots)(deps);

  const perBot = bots.map((botId) => ({
    botId,
    log: readLog(botId, deps).filter((rec) => rec?.threadId && (!backendFilter || rec.backend === backendFilter)),
  }));

  const backendNames = [...new Set(perBot.flatMap(({ log }) => log.map((rec) => rec.backend)))];
  const warnings = [];
  const liveByBackend = new Map();
  const openByBackend = new Map();
  for (const name of backendNames) {
    const backend = resolveBackend(name);
    if (!backend) {
      warnings.push(`The "${name}" backend is not one this grokbot-dispatcher has: its threads show as unknown`);
      continue;
    }
    let worker;
    try {
      worker = makeWorker({ backend, env });
      await worker.connect();
    } catch (e) {
      warnings.push(`The "${name}" backend's sessions could not be read: ${redactSecrets(e?.message ?? String(e))}`);
      continue;
    }
    // Status/last-activity and the open command come from two independent reads: one failing must not blank the
    // other out (a live-status hiccup shouldn't cost the user their copy-pasteable open command, or the reverse).
    if (worker.supports("events")) {
      try {
        const snapshot = await worker.events.snapshot();
        const byId = new Map();
        for (const t of [...(snapshot.threads ?? []), ...(snapshot.archivedThreads ?? [])]) if (!byId.has(t.id)) byId.set(t.id, t);
        liveByBackend.set(name, byId);
      } catch (e) {
        warnings.push(`The "${name}" backend's thread status could not be read: ${redactSecrets(e?.message ?? String(e))}`);
      }
    }
    if (worker.supports("threads")) {
      try {
        const openMap = new Map();
        for (const t of await worker.threads.list({ archived: true })) {
          if (t?.open || t?.appLink) openMap.set(t.id, { open: t.open ?? null, appLink: appLinkOf(t.appLink) });
        }
        openByBackend.set(name, openMap);
      } catch (e) {
        warnings.push(`The "${name}" backend's open commands could not be read: ${redactSecrets(e?.message ?? String(e))}`);
      }
    }
  }

  const rows = [];
  for (const { botId, log } of perBot) {
    for (const rec of log) {
      const live = liveByBackend.get(rec.backend)?.get(rec.threadId) ?? null;
      const held = takeovers[rec.threadId];
      const { open = null, appLink = null } = openByBackend.get(rec.backend)?.get(rec.threadId) ?? {};
      const worktreePath = live?.worktreePath ?? rec.worktreePath ?? null;
      const branch = live?.branch ?? rec.branch ?? null;
      rows.push({
        bot: botId,
        // The bot's display name (bots.json), null when it has none.
        botName: names[String(botId).toLowerCase()]?.name ?? null,
        backend: rec.backend,
        threadId: rec.threadId,
        // The title is never redacted anywhere in this codebase (docs/standards.md); these three are the user's
        // or the dispatcher's own choice of path, branch and command, not free text from a turn or a process, but
        // they're shown on a page with a copy button, so a stray secret-shaped name in one is still masked.
        title: live?.title ?? rec.title ?? null,
        status: sessionOverviewStatus(live, held),
        lastActivityAt: live ? lastActivityIso(live) : null,
        open: open ? redactSecrets(open) : null,
        ...(appLink ? { appLink } : {}),
        worktreePath: worktreePath ? redactSecrets(worktreePath) : null,
        branch: branch ? redactSecrets(branch) : null,
      });
    }
  }
  rows.sort((a, b) => String(b.lastActivityAt ?? "").localeCompare(String(a.lastActivityAt ?? "")));
  return { rows, warnings };
}

/** A backend's app link, if it is one: an app's own `scheme://` link, never a web or file one (the page links to it). */
function appLinkOf(link) {
  if (typeof link !== "string" || link.length > 300) return null;
  const m = /^([a-z][a-z0-9+.-]*):\/\/\S+$/.exec(link);
  return m && !["http", "https", "file", "javascript", "data"].includes(m[1]) ? link : null;
}

/** One of "running", "waiting", "idle", "taken-over" or "unknown" (no live match for the thread). */
export function sessionOverviewStatus(live, held) {
  if (HELD_STATES.has(held?.state)) return "taken-over";
  if (!live) return "unknown";
  if (live.pendingRuntimeRequest) return "waiting";
  return isBusy(live) ? "running" : "idle";
}

/** The newest of a shell thread's activity timestamps (its latest run, else its last message, else its creation). */
function lastActivityIso(t) {
  for (const v of [t.updatedAt, t.latestRunCompletedAt, t.latestRunStartedAt, t.latestUserMessageAt, t.createdAt]) {
    if (typeof v === "string" && Number.isFinite(Date.parse(v))) return v;
  }
  return null;
}
