import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, renameSync, statSync } from "node:fs";
import path from "node:path";
import { botsDir, notifyStatePath } from "./paths.js";

/**
 * Notify state machine for bot-launched threads.
 *
 * Input is the T3 shell thread (OrchestrationV2ThreadShell, pingdotgg/t3code
 * packages/contracts/src/orchestrationV2.ts): `status` is the latest run's status
 * ("idle" when the thread has no run), `latestRunId`, `latestRunCompletedAt`,
 * `pendingRuntimeRequest` ({ id, kind, createdAt } | null).
 */

export const TERMINAL_RUN_STATUSES = new Set([
  "completed",
  "failed",
  "interrupted",
  "cancelled",
  "rolled_back",
]);

export const APPROVAL_STATUS = "approval-pending";

/**
 * Derive the notifiable state of a shell thread.
 * @returns {{ status: string, key: string, at: string | null } | null} null while running / idle.
 */
export function deriveNotifyState(shellThread) {
  if (!shellThread) return null;
  const pending = shellThread.pendingRuntimeRequest;
  if (pending?.id) {
    return {
      status: APPROVAL_STATUS,
      key: `approval:${pending.id}`,
      at: toIso(pending.createdAt),
    };
  }
  const status = shellThread.status;
  if (TERMINAL_RUN_STATUSES.has(status) && shellThread.latestRunId) {
    return {
      status,
      key: `${status}:${shellThread.latestRunId}`,
      at: toIso(shellThread.latestRunCompletedAt),
    };
  }
  return null;
}

function toIso(value) {
  if (value == null) return null;
  if (typeof value === "string") return value;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

/** Notify payload: ids and status only, never thread content. */
export function buildNotifyPayload({ bot, shellThread, derived, nowIso }) {
  return {
    bot,
    threadId: shellThread.id,
    title: shellThread.title ?? null,
    projectId: shellThread.projectId ?? null,
    status: derived.status,
    at: derived.at ?? nowIso,
  };
}

/**
 * Decide what to send.
 * @param {object} input
 * @param {{ bot: string, threadId: string }[]} input.tracked bot-launched threads
 * @param {Map<string, object>} input.liveById shell threads by id
 * @param {{ threads: Record<string, { key: string }> }} input.state persisted last-notified state
 * @param {boolean} input.baseline first run ever: record current states without sending
 * @param {string} [input.notBefore] ISO time the watcher first started; older states are recorded, never sent
 * @param {(bot: string) => boolean} input.isConfigured bot has a webhook
 * @param {string} [input.nowIso]
 * @returns {{ send: { bot, threadId, key, payload }[], record: Record<string, object> }}
 *   `record` entries are written to state immediately (baseline / unconfigured);
 *   `send` entries are recorded only after delivery.
 */
export function planNotifications({ tracked, liveById, state, baseline, notBefore, isConfigured, nowIso }) {
  const now = nowIso ?? new Date().toISOString();
  const send = [];
  const record = {};
  for (const { bot, threadId } of tracked) {
    const live = liveById.get(threadId);
    if (!live || live.deletedAt) continue;
    const derived = deriveNotifyState(live);
    if (!derived) continue;
    const prev = state.threads?.[threadId];
    if (prev?.key === derived.key) continue;
    // Older than the watcher's first start: record, never send (no first-run flood, even for a
    // thread missing from the first snapshot). On the baseline pass also anything not provably
    // newer, but a state reached after the start (e.g. the launch that started the watcher) sends.
    if (isBefore(derived.at, notBefore) || (baseline && !isAtOrAfter(derived.at, notBefore))) {
      record[threadId] = { bot, key: derived.key, status: derived.status, at: now, outcome: "baseline" };
      continue;
    }
    if (!isConfigured(bot)) {
      record[threadId] = { bot, key: derived.key, status: derived.status, at: now, outcome: "no-config" };
      continue;
    }
    send.push({
      bot,
      threadId,
      key: derived.key,
      payload: buildNotifyPayload({ bot, shellThread: live, derived, nowIso: now }),
    });
  }
  return { send, record };
}

function isBefore(at, cutoff) {
  const a = Date.parse(at ?? "");
  const c = Date.parse(cutoff ?? "");
  return Number.isFinite(a) && Number.isFinite(c) && a < c;
}

function isAtOrAfter(at, cutoff) {
  const a = Date.parse(at ?? "");
  const c = Date.parse(cutoff ?? "");
  return Number.isFinite(a) && Number.isFinite(c) && a >= c;
}

/** All bot-launched threads from ~/.t3/bots/<bot>.threads.json; first log wins on duplicates. */
export function readTrackedThreads(deps = {}) {
  const dir = deps.botsDir ?? botsDir();
  if (!existsSync(dir)) return [];
  const seen = new Set();
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith(".threads.json")) continue;
    const bot = name.slice(0, -".threads.json".length);
    let threads = [];
    try {
      const data = JSON.parse(readFileSync(path.join(dir, name), "utf8"));
      threads = Array.isArray(data.threads) ? data.threads : [];
    } catch {
      continue;
    }
    for (const rec of threads) {
      if (!rec?.threadId || seen.has(rec.threadId)) continue;
      seen.add(rec.threadId);
      out.push({ bot, threadId: rec.threadId });
    }
  }
  return out;
}

export function readNotifyState(deps = {}) {
  const file = deps.stateFile ?? notifyStatePath();
  if (!existsSync(file)) return { exists: false, state: { version: 1, threads: {} } };
  try {
    const data = JSON.parse(readFileSync(file, "utf8"));
    const threads = data && typeof data.threads === "object" && data.threads ? data.threads : {};
    return { exists: true, state: { version: 1, createdAt: data.createdAt, threads } };
  } catch {
    // Corrupt file: keep catching up, but only states newer than its last write (no replay flood).
    let createdAt;
    try {
      createdAt = statSync(file).mtime.toISOString();
    } catch {
      createdAt = new Date().toISOString();
    }
    return { exists: true, state: { version: 1, createdAt, threads: {} } };
  }
}

export function writeNotifyState(state, deps = {}) {
  const file = deps.stateFile ?? notifyStatePath();
  mkdirSync(path.dirname(file), { recursive: true });
  writeAtomic(file, `${JSON.stringify(state, null, 2)}\n`);
}

export function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, "utf8");
  try {
    renameSync(tmp, file);
  } catch {
    writeFileSync(file, text, "utf8");
  }
}
