import { findBackend, openWorker } from "../backend/index.js";
import { redactSecrets } from "../redact.js";
import { readNotifyConfig } from "../state/notify-config.js";
import { botThreads } from "../state/thread-store.js";
import { readBots } from "../state/bots.js";
import { HELD_STATES, readTakeovers } from "../state/takeover-store.js";
import { isBusy, isLimitStopped, TERMINAL_RUN_STATUSES } from "../wake/statuses.js";
import { isShellThreadSettled } from "../watcher/core/planning.js";
import { carriedSnoozeFields, snoozeFields } from "../thread-snooze.js";

/**
 * Every bot-run thread or session across every backend this install has (the `sessions` command): each bot's
 * threads in the thread store (`--bot`: one bot; left out, every configured bot, `notify.json`'s), merged with their
 * own backend's live state (readLiveThreads, which the setup page's Active and Settled lists read too). Never
 * throws: a backend that can't be read is named in `warnings` and its threads show `status: "unknown"`.
 * @param {{ bot?: string, backend?: string, env?: object }} [opts] `backend` keeps only that backend's threads
 * @returns {Promise<{ rows: object[], warnings: string[] }>}
 */
export async function listSessionOverview({ bot, backend: backendFilter, env } = {}, deps = {}) {
  const readLog = deps.readThreads ?? botThreads;
  const readConfig = deps.readNotifyConfig ?? readNotifyConfig;
  const bots = bot ? [bot] : Object.keys(readConfig(deps).bots ?? {});
  const takeovers = (deps.readTakeovers ?? readTakeovers)(deps).threads;
  const names = (deps.readBots ?? readBots)(deps);

  const perBot = bots.map((botId) => ({
    botId,
    log: readLog(botId, deps).filter((rec) => rec?.threadId && (!backendFilter || rec.backend === backendFilter)),
  }));

  const reads = await readLiveThreads([...new Set(perBot.flatMap(({ log }) => log.map((rec) => rec.backend)))], { env }, deps);
  const warnings = [...reads.values()].flatMap((r) => r.warnings);

  const rows = [];
  for (const { botId, log } of perBot) {
    for (const rec of log) {
      const live = liveFields(rec, reads.get(rec.backend), takeovers[rec.threadId]);
      rows.push({
        bot: botId,
        // The bot's display name (bots.json), null when it has none.
        botName: names[String(botId).toLowerCase()]?.name ?? null,
        backend: rec.backend,
        threadId: rec.threadId,
        title: live.title,
        status: live.status,
        ...(live.runStatus ? { runStatus: live.runStatus } : {}),
        ...carriedSnoozeFields(live),
        lastActivityAt: live.lastActivityAt,
        open: live.open,
        ...(live.appLink ? { appLink: live.appLink } : {}),
        worktreePath: live.worktreePath,
        branch: live.branch,
      });
    }
  }
  rows.sort((a, b) => String(b.lastActivityAt ?? "").localeCompare(String(a.lastActivityAt ?? "")));
  return { rows, warnings };
}

/**
 * Each backend's live state of its threads, one read per backend: `events.snapshot()` (the same T3 shell-thread
 * model the wake engine reads, so a CLI backend's sessions show the way T3's threads do) and `threads.list()`'s
 * `open` (the exact command that opens a thread live; CLI backends only, T3 has none) and `appLink` (the link that
 * opens it in the backend's desktop app). The two reads are independent: one failing must not blank the other out.
 * Never throws: what can't be read is named in that backend's `warnings`.
 * @param {string[]} backendNames
 * @returns {Promise<Map<string, { live: Map<string, object> | null, open: Map<string, { open: string | null, appLink: string | null }> | null, warnings: string[] }>>}
 */
export async function readLiveThreads(backendNames, { env } = {}, deps = {}) {
  const resolveBackend = deps.findBackend ?? findBackend;
  const makeWorker = deps.openWorker ?? openWorker;
  const out = new Map();
  for (const name of new Set(backendNames)) {
    const read = { live: null, open: null, warnings: [] };
    out.set(name, read);
    const backend = resolveBackend(name);
    if (!backend) {
      read.warnings.push(`The "${name}" backend is not one this grokbot-dispatcher has: its threads show as unknown`);
      continue;
    }
    let worker;
    try {
      worker = makeWorker({ backend, env });
      await worker.connect();
    } catch (e) {
      read.warnings.push(`The "${name}" backend's sessions could not be read: ${redactSecrets(e?.message ?? String(e))}`);
      continue;
    }
    if (worker.supports("events")) {
      try {
        const snapshot = await worker.events.snapshot();
        const byId = new Map();
        for (const t of [...(snapshot.threads ?? []), ...(snapshot.archivedThreads ?? [])]) if (!byId.has(t.id)) byId.set(t.id, t);
        read.live = byId;
      } catch (e) {
        read.warnings.push(`The "${name}" backend's thread status could not be read: ${redactSecrets(e?.message ?? String(e))}`);
      }
    }
    if (worker.supports("threads")) {
      try {
        const openMap = new Map();
        for (const t of await worker.threads.list({ archived: true })) {
          if (t?.open || t?.appLink || t?.remoteControl) openMap.set(t.id, { open: t.open ?? null, appLink: appLinkOf(t.appLink), remoteControl: remoteControlOf(t.remoteControl) });
        }
        read.open = openMap;
      } catch (e) {
        read.warnings.push(`The "${name}" backend's open commands could not be read: ${redactSecrets(e?.message ?? String(e))}`);
      }
    }
  }
  return out;
}

/**
 * One stored thread's fields from its backend's live read (readLiveThreads) and its takeover record: `title`,
 * `status`, `takeover` ("paused" or "taken-over" while the user holds it; null), `liveSettled` (whether the backend
 * has it settled; null when it has no live state for it), `snoozed` (whether the backend shows it snoozed: the
 * `snooze` command, T3's app or T3's usage-limit snooze; null without live state) and `snoozedUntil` (its wake
 * time, when it has one; else null), `runStatus`, `lastActivityAt`, `open`, `appLink`,
 * `remoteControl` (a settled claude session's Remote Control turn-off: `{ state, reason? }` or null),
 * `worktreePath` and `branch`, the live value first and the stored one when the backend has none. The title is never redacted anywhere in this codebase
 * (docs/standards.md); the command, path and branch are the user's or the dispatcher's own choice, not free text from
 * a turn or a process, but they're shown on a page with a copy button, so a stray secret-shaped name is still masked.
 */
export function liveFields(rec, read, held) {
  const live = read?.live?.get(rec.threadId) ?? null;
  const { open = null, appLink = null, remoteControl = null } = read?.open?.get(rec.threadId) ?? {};
  // A Settled thread is nobody's to hold: settling drops its takeover (lib/sessions/thread-actions.js), so an entry
  // left over is never shown as one.
  const takeover = rec.state === "settled" || !HELD_STATES.has(held?.state) ? null : held.state;
  const status = sessionOverviewStatus(live, takeover ? held : null);
  const worktreePath = live?.worktreePath ?? rec.worktreePath ?? null;
  const branch = live?.branch ?? rec.branch ?? null;
  const snooze = live ? snoozeFields(live) : null;
  return {
    title: live?.title ?? rec.title ?? null,
    status,
    takeover,
    liveSettled: live ? isShellThreadSettled(live) : null,
    snoozed: snooze ? Boolean(snooze.snoozed) : null,
    snoozedUntil: snooze?.snoozedUntil ?? null,
    runStatus: status === "idle" ? lastRunStatus(live) : null,
    lastActivityAt: live ? lastActivityIso(live) : null,
    open: open ? redactSecrets(open) : null,
    appLink,
    remoteControl,
    worktreePath: worktreePath ? redactSecrets(worktreePath) : null,
    branch: branch ? redactSecrets(branch) : null,
  };
}

/** A settled session's Remote Control outcome (claude), as the page shows it: `{ state, reason? }` of known words only. */
function remoteControlOf(rc) {
  if (!rc || !["pending", "off", "failed"].includes(rc.state)) return null;
  return { state: rc.state, ...(typeof rc.reason === "string" && /^[a-z][a-z0-9:-]{0,60}$/.test(rc.reason) ? { reason: rc.reason } : {}) };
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

/**
 * How an idle thread's latest run ended: "completed", "failed", "interrupted", "cancelled", "rolled_back", or
 * "limit" (it stopped on the account's usage limit); null when it has no ended run.
 */
export function lastRunStatus(live) {
  if (!live || !TERMINAL_RUN_STATUSES.has(live.status)) return null;
  return isLimitStopped(live) ? "limit" : live.status;
}

/** The newest of a shell thread's activity timestamps (its latest run, else its last message, else its creation). */
function lastActivityIso(t) {
  for (const v of [t.updatedAt, t.latestRunCompletedAt, t.latestRunStartedAt, t.latestUserMessageAt, t.createdAt]) {
    if (typeof v === "string" && Number.isFinite(Date.parse(v))) return v;
  }
  return null;
}
