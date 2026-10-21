import { readFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import path from "node:path";
import { botSentLogPath, botsDir } from "./paths.js";
import { writeAtomic } from "./notify-state.js";

/**
 * What a bot sent through t3bot, per thread, in ~/.t3/bots/<bot>.sent.json:
 * `{ "threads": { "<threadId>": { "messages": ["<messageId>", …], "requests": { "<requestId>": "answer"|"approve" } } } }`.
 *
 * T3 cannot tell these apart from what the user types in the app (both are createdBy "user"), so
 * `read` uses this log: a user message whose id is recorded here came from that bot, any other one
 * from the user.
 */

function sentFile(botName, deps = {}) {
  return deps.sentLogFile ?? botSentLogPath(botName);
}

export function readSentLog(botName, deps = {}) {
  const file = sentFile(botName, deps);
  if (!existsSync(file)) return { threads: {} };
  try {
    const data = JSON.parse(readFileSync(file, "utf8"));
    return { threads: data && typeof data.threads === "object" && data.threads ? data.threads : {} };
  } catch {
    return { threads: {} };
  }
}

function update(botName, threadId, fn, deps = {}) {
  const file = sentFile(botName, deps);
  const log = readSentLog(botName, deps);
  const entry = log.threads[threadId] ?? { messages: [], requests: {} };
  entry.messages ??= [];
  entry.requests ??= {};
  fn(entry);
  log.threads[threadId] = entry;
  mkdirSync(path.dirname(file), { recursive: true });
  writeAtomic(file, `${JSON.stringify(log, null, 2)}\n`);
}

/** Record a user message this bot sent (launch prompt, send, compact). */
export function recordSentMessage(botName, threadId, messageId, deps = {}) {
  if (!botName || !threadId || !messageId) return;
  update(botName, threadId, (e) => {
    if (!e.messages.includes(messageId)) e.messages.push(messageId);
  }, deps);
}

/** Record a question or approval this bot answered. */
export function recordAnsweredRequest(botName, threadId, requestId, how, deps = {}) {
  if (!botName || !threadId || !requestId) return;
  update(botName, threadId, (e) => {
    e.requests[requestId] = how;
  }, deps);
}

/**
 * Every bot's sent log for one thread: { messages: Map<messageId, bot>, requests: Map<requestId, bot> }.
 * @param {object} [deps] `sentLogsDir` overrides ~/.t3/bots
 */
export function sentByThread(threadId, deps = {}) {
  const dir = deps.sentLogsDir ?? botsDir();
  const messages = new Map();
  const requests = new Map();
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
    for (const id of entry.messages ?? []) if (!messages.has(id)) messages.set(id, bot);
    for (const id of Object.keys(entry.requests ?? {})) if (!requests.has(id)) requests.set(id, bot);
  }
  return { messages, requests };
}
