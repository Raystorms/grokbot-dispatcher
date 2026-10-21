import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync } from "node:fs";
import path from "node:path";
import { takeoverStatePath } from "./paths.js";
import { writeAtomic } from "./notify-state.js";

/**
 * Takeover: the user typing in a bot's thread themselves.
 *
 * ~/.t3/bots/takeover.json: `{ "threads": { "<threadId>": { bot, state, ... } } }` where state is
 * - "paused": the watcher saw the user step in, woke the bot once (`notified`), and holds that
 *   bot's notifications for the thread until it is handed back;
 * - "taken-over": the bot confirmed the user has the thread; still held;
 * - "handed-back": the bot gave it back; the watcher resyncs to the thread's current state (nothing
 *   that happened meanwhile is replayed) and removes the entry.
 * The file outlives the watcher, so a pause survives a restart.
 */

export const STEPPED_IN_STATUS = "user-stepped-in";
export const HELD_STATES = new Set(["paused", "taken-over"]);

export function readTakeovers(deps = {}) {
  const file = deps.takeoverFile ?? takeoverStatePath();
  if (!existsSync(file)) return { threads: {} };
  try {
    const data = JSON.parse(readFileSync(file, "utf8"));
    return { threads: data && typeof data.threads === "object" && data.threads ? data.threads : {} };
  } catch {
    return { threads: {} };
  }
}

const LOCK_STALE_MS = 10_000;
const sleepMs = (n) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, n);

/**
 * The watcher and the CLI both write takeover.json, so each read-modify-write holds a lock file
 * (atomic rename alone would let one side's stale read overwrite the other's update).
 */
function withLock(file, fn, deps = {}) {
  const lock = `${file}.lock`;
  const deadline = Date.now() + (deps.lockWaitMs ?? 5000);
  mkdirSync(path.dirname(file), { recursive: true });
  for (;;) {
    try {
      closeSync(openSync(lock, "wx"));
      break;
    } catch (e) {
      if (e?.code !== "EEXIST") throw e;
      try {
        // Left behind by a crashed writer: no update takes anywhere near this long.
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) {
          unlinkSync(lock);
          continue;
        }
      } catch {
        continue; // released between the open and the stat
      }
      if (Date.now() > deadline) throw new Error(`${path.basename(file)} is locked by another t3bot process; try again`);
      sleepMs(15);
    }
  }
  try {
    return fn();
  } finally {
    try {
      unlinkSync(lock);
    } catch {
      /* ignore */
    }
  }
}

/** Read-modify-write one thread's entry; `fn(prev)` returns the new entry, or null to remove it. */
export function updateTakeover(threadId, fn, deps = {}) {
  const file = deps.takeoverFile ?? takeoverStatePath();
  return withLock(
    file,
    () => {
      const data = readTakeovers(deps);
      const next = fn(data.threads[threadId] ?? null);
      if (next) data.threads[threadId] = next;
      else delete data.threads[threadId];
      writeAtomic(file, `${JSON.stringify(data, null, 2)}\n`);
      return next;
    },
    deps,
  );
}

export function takeoverState(threadId, deps = {}) {
  return readTakeovers(deps).threads[threadId] ?? null;
}

function ms(v) {
  const t = Date.parse(v ?? "");
  return Number.isFinite(t) ? t : NaN;
}

/** A question or approval was waiting when the message was sent, so the message answers it. */
function answersPendingRequest(runtimeRequests, atMs) {
  return (runtimeRequests ?? []).some((r) => {
    const created = ms(r.createdAt);
    if (!(created <= atMs)) return false;
    if (r.status === "pending") return true;
    const resolved = ms(r.resolvedAt);
    return Number.isFinite(resolved) && resolved >= atMs;
  });
}

/**
 * User-role messages: `projection.messages` is what T3 derives the shell's `latestUserMessageAt`
 * from, so a message the shell reports is there; visible turn items are the fallback.
 */
function userMessages(projection) {
  if (Array.isArray(projection?.messages)) {
    return projection.messages
      .filter((m) => m?.role === "user")
      .map((m) => ({ messageId: m.id, createdBy: m.createdBy, at: m.createdAt ?? m.updatedAt, updatedAt: m.updatedAt ?? m.createdAt }));
  }
  return (projection?.visibleTurnItems ?? [])
    .map((v) => v.item)
    .filter((i) => i?.type === "user_message")
    .map((i) => ({ messageId: i.messageId ?? i.id, createdBy: i.createdBy, at: i.startedAt ?? i.updatedAt, updatedAt: i.updatedAt ?? i.startedAt }));
}

/**
 * Sort the user messages newer than `sinceIso`: sent by a bot through t3bot, an answer to a
 * pending question/approval (T3 cancels the request and steers the message into the run), or
 * the user stepping in. Messages T3 itself or an agent wrote (`createdBy` other than "user")
 * are never stepping in.
 * @param {object} projection thread projection
 * @param {string | null} sinceIso
 * @param {{ messages: Map<string, string> }} sent every bot's sent log for the thread
 * @returns {{ steppedIn: { messageId: string, at: string } | null, bot: number, answers: number,
 *   other: number, seenUpTo: string | null }} `seenUpTo`: newest user message in the projection
 */
export function classifyNewUserMessages(projection, sinceIso, sent) {
  const since = ms(sinceIso);
  const out = { steppedIn: null, bot: 0, answers: 0, other: 0, seenUpTo: null };
  const all = userMessages(projection);
  for (const m of all) if (!(ms(m.updatedAt) <= ms(out.seenUpTo))) out.seenUpTo = m.updatedAt ?? out.seenUpTo;
  const fresh = all
    .filter((m) => !Number.isFinite(since) || ms(m.updatedAt) > since)
    .sort((a, b) => ms(a.at) - ms(b.at));
  for (const m of fresh) {
    if (m.createdBy && m.createdBy !== "user") {
      out.other++;
      continue;
    }
    if (m.messageId && sent?.messages?.has(m.messageId)) {
      out.bot++;
      continue;
    }
    if (answersPendingRequest(projection?.runtimeRequests, ms(m.at))) {
      out.answers++;
      continue;
    }
    out.steppedIn ??= { messageId: m.messageId, at: m.at };
  }
  return out;
}
