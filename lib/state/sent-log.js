import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { botSentLogPath, botsDir } from "../paths.js";
import { readJsonSafe, updateJsonFile } from "../json-store.js";
import { isPidAlive } from "../process-util.js";

/**
 * What a bot sent through grokbot-dispatcher, per thread, in ~/.grokbot-dispatcher/<bot>.sent.json:
 * `{ "threads": { "<threadId>": { "messages": ["<messageId>", …], "requests": { "<requestId>": "answer"|"approve" } } } }`.
 *
 * T3 cannot tell these apart from what the user types in the app (both are createdBy "user"), so
 * `read` uses this log: a user message whose id is recorded here came from that bot, any other one
 * from the user. Watcher nudges and pause asks also have a kind in `messageKinds`, keyed by id.
 *
 * `--wait` also leaves two things for the watcher: `waits` ({ "<pid>": "<until ISO>" }) while a
 * `launch`/`send --wait` is waiting on the thread (the watcher holds that thread's wakes), and
 * `seen` (notify keys such as "completed:<runId>" the wait returned), which the watcher records
 * instead of waking the bot for a result it already has.
 */

/** Keep this many seen keys per thread. */
const MAX_SEEN = 50;

function sentFile(botId, deps = {}) {
  return deps.sentLogFile ?? botSentLogPath(botId);
}

export function readSentLog(botId, deps = {}) {
  const data = readJsonSafe(sentFile(botId, deps));
  return { threads: data && typeof data.threads === "object" && data.threads ? data.threads : {} };
}

/** Locked read-modify-write, so parallel grokbot-dispatcher commands for one bot don't drop each other's records. */
function update(botId, threadId, fn, deps = {}) {
  updateJsonFile(
    sentFile(botId, deps),
    (log) => {
      if (!log.threads || typeof log.threads !== "object") log.threads = {};
      const entry = log.threads[threadId] ?? { messages: [], requests: {} };
      entry.messages ??= [];
      entry.requests ??= {};
      fn(entry);
      log.threads[threadId] = entry;
    },
    { ...deps, empty: () => ({ threads: {} }) },
  );
}

/** Record a user message this bot sent (launch prompt, send, compact). */
export function recordSentMessage(botId, threadId, messageId, deps = {}) {
  if (!botId || !threadId || !messageId) return;
  update(botId, threadId, (e) => {
    if (!e.messages.includes(messageId)) e.messages.push(messageId);
    if (deps.kind) (e.messageKinds ??= {})[messageId] = deps.kind;
  }, deps);
}

/**
 * Take back a message id recorded for a prompt that is known not to have reached the thread (a CLI session
 * refused it): left in, it would count as sent and shift the numbering of later prompts of the same text
 * (lib/sessions/session-feed.js nextSentPromptId), so a repeat the user types would read as the bot's.
 */
export function forgetSentMessage(botId, threadId, messageId, deps = {}) {
  if (!botId || !threadId || !messageId) return;
  update(botId, threadId, (e) => {
    e.messages = e.messages.filter((id) => id !== messageId);
    if (e.messageKinds) delete e.messageKinds[messageId];
  }, deps);
}

/** Record a question or approval this bot answered. */
export function recordAnsweredRequest(botId, threadId, requestId, how, deps = {}) {
  if (!botId || !threadId || !requestId) return;
  update(botId, threadId, (e) => {
    e.requests[requestId] = how;
  }, deps);
}

/**
 * Mark that this process is about to `--wait` on the thread (until `untilMs`, a backstop should it
 * die without `endWait`). Call before dispatching, so the watcher can't wake the bot first.
 */
export function beginWait(botId, threadId, untilMs, deps = {}) {
  if (!botId || !threadId) return;
  const pid = String(deps.pid ?? process.pid);
  update(botId, threadId, (e) => {
    e.waits = { ...(e.waits ?? {}), [pid]: new Date(untilMs).toISOString() };
  }, deps);
}

/** The wait is over; `seenKeys` are the notify keys its result showed the bot. */
export function endWait(botId, threadId, seenKeys = [], deps = {}) {
  if (!botId || !threadId) return;
  const pid = String(deps.pid ?? process.pid);
  update(botId, threadId, (e) => {
    if (e.waits) {
      delete e.waits[pid];
      if (!Object.keys(e.waits).length) delete e.waits;
    }
    const keys = seenKeys.filter(Boolean);
    if (keys.length) e.seen = [...(e.seen ?? []).filter((k) => !keys.includes(k)), ...keys].slice(-MAX_SEEN);
  }, deps);
}

/**
 * Notify keys a `--wait` result showed: the pending question/approval, else how the latest run ended.
 * @param {{ lastRunId?: string | null, lastRunStatus?: string | null, running?: boolean, pendingApproval?: { id: string, type: string } | null }} turn
 */
export function seenKeysFromTurn(turn, terminalStatuses) {
  if (!turn) return [];
  if (turn.pendingApproval?.id) return [`${turn.pendingApproval.type === "question" ? "question" : "approval"}:${turn.pendingApproval.id}`];
  if (!turn.running && turn.lastRunId && terminalStatuses.has(turn.lastRunStatus)) return [`${turn.lastRunStatus}:${turn.lastRunId}`];
  return [];
}

/**
 * Every bot's sent log for one thread: { messages: Map<messageId, bot>, messageKinds: Map<messageId, kind>, requests: Map<requestId, bot>,
 * waiting: Set<bot>, seen: Map<bot, Set<key>> } (`waiting`/`seen` keyed by lower-case bot name).
 * @param {object} [deps] `sentLogsDir` overrides ~/.grokbot-dispatcher; `now`, `isAlive` for tests
 */
export function sentByThread(threadId, deps = {}) {
  const dir = deps.sentLogsDir ?? botsDir();
  const now = deps.now ?? Date.now();
  const alive = deps.isAlive ?? isPidAlive;
  const messages = new Map();
  const messageKinds = new Map();
  const requests = new Map();
  const waiting = new Set();
  const seen = new Map();
  let names = [];
  try {
    names = existsSync(dir) ? readdirSync(dir).sort() : [];
  } catch {
    names = [];
  }
  for (const name of names) {
    if (!name.endsWith(".sent.json")) continue;
    const bot = name.slice(0, -".sent.json".length);
    const entry = readSentLog(bot, { sentLogFile: path.join(dir, name) }).threads[threadId];
    if (!entry) continue;
    for (const id of entry.messages ?? []) {
      if (messages.has(id)) continue;
      messages.set(id, bot);
      if (Object.hasOwn(entry.messageKinds ?? {}, id)) messageKinds.set(id, entry.messageKinds[id]);
    }
    for (const id of Object.keys(entry.requests ?? {})) if (!requests.has(id)) requests.set(id, bot);
    const lower = bot.toLowerCase();
    for (const [pid, until] of Object.entries(entry.waits ?? {})) {
      if (Date.parse(until) > now && alive(Number(pid))) waiting.add(lower);
    }
    if (Array.isArray(entry.seen) && entry.seen.length) {
      const set = seen.get(lower) ?? new Set();
      for (const k of entry.seen) set.add(k);
      seen.set(lower, set);
    }
  }
  return { messages, messageKinds, requests, waiting, seen };
}
