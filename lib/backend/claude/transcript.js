import { closeSync, existsSync, fstatSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { redactSecrets, redactStrict } from "../../redact.js";
import { promptDigest } from "../../sessions/hook-events.js";

/**
 * A Claude Code session's history, from its transcript: `<config dir>/projects/<cwd as a folder name>/<session
 * id>.jsonl`, one JSON object per line (Claude Code's own record; its docs say the format is internal and
 * changes between versions, so it is read defensively). A line is a message (`user`, `assistant`), a `system`
 * line (a compaction's `compact_boundary`, turn bookkeeping) or one of many bookkeeping lines; each message line
 * has `uuid` and `parentUuid`, and the conversation is the chain from the newest line back. Two writers, or a
 * rewind, leave several branches in one file: the newest one is the conversation. A compaction starts a new
 * chain (`parentUuid: null`) whose `logicalParentUuid` names the line before it.
 *
 * Only the file's last TRANSCRIPT_TAIL_MAX bytes are read; lines that aren't JSON, or of a type not known here,
 * are skipped. Text is redacted (redactSecrets); tool output is never read into the result, only one-line step
 * titles (redactStrict).
 */

export const TRANSCRIPT_TAIL_MAX = 8 * 1024 * 1024;
const PROJECT_DIRS_MAX = 5000;
const STEP_DETAIL_MAX = 120;
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

/** Claude Code's config folder: CLAUDE_CONFIG_DIR (the CLI's own setting), else ~/.claude. */
export function claudeConfigDir(env = process.env) {
  const dir = env.CLAUDE_CONFIG_DIR;
  return typeof dir === "string" && dir.trim() ? path.resolve(dir.trim()) : path.join(homedir(), ".claude");
}

/** The transcript folder name for a working directory: its real path with every non-alphanumeric character as `-`. */
export function projectDirName(cwd) {
  let real = cwd;
  try {
    real = realpathSync.native(cwd);
  } catch {
    /* gone: the name it had */
  }
  return String(real).replace(/[^A-Za-z0-9]/g, "-");
}

/**
 * The transcript file of a session, or null. The path is built from the session id (checked: no separators) and
 * the session's working directory; when that file isn't there (a long path the CLI shortens), the project
 * folders are searched for `<id>.jsonl`.
 * @param {{ sessionId: string, cwd?: string | null, configDir?: string }} where
 */
export function transcriptPath({ sessionId, cwd, configDir = claudeConfigDir() }) {
  if (typeof sessionId !== "string" || !SESSION_ID_RE.test(sessionId)) return null;
  const projects = path.join(configDir, "projects");
  const file = `${sessionId}.jsonl`;
  if (cwd) {
    const direct = path.join(projects, projectDirName(cwd), file);
    if (existsSync(direct)) return direct;
  }
  let dirs = [];
  try {
    dirs = readdirSync(projects, { withFileTypes: true }).filter((d) => d.isDirectory()).slice(0, PROJECT_DIRS_MAX);
  } catch {
    return null;
  }
  for (const d of dirs) {
    const candidate = path.join(projects, d.name, file);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** The last `max` bytes of a file as lines (a first line cut in half is dropped). */
export function readTailLines(file, max = TRANSCRIPT_TAIL_MAX) {
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - max);
    const buf = Buffer.alloc(size - start);
    let len = 0;
    for (let n; len < buf.length && (n = readSync(fd, buf, len, buf.length - len, start + len)) > 0; ) len += n;
    const lines = buf.subarray(0, len).toString("utf8").split("\n");
    if (start > 0) lines.shift();
    return lines;
  } finally {
    closeSync(fd);
  }
}

const parseLine = (line) => {
  if (!line || line[0] !== "{") return null;
  try {
    const d = JSON.parse(line);
    return d && typeof d === "object" && !Array.isArray(d) ? d : null;
  } catch {
    return null;
  }
};

const CHAIN_TYPES = new Set(["user", "assistant", "system", "attachment"]);
const MESSAGE_TYPES = new Set(["user", "assistant"]);

/**
 * The lines of the newest branch, oldest first: from the newest message line (by file order; side chains, a
 * subagent's, left out) back through `parentUuid`, and across a compaction through `logicalParentUuid`.
 */
export function newestBranch(records) {
  const byUuid = new Map();
  let leaf = null;
  for (const r of records) {
    if (!r || typeof r.uuid !== "string" || !CHAIN_TYPES.has(r.type) || r.isSidechain === true) continue;
    byUuid.set(r.uuid, r);
    if (MESSAGE_TYPES.has(r.type)) leaf = r;
  }
  const chain = [];
  const seen = new Set();
  for (let cur = leaf; cur && !seen.has(cur.uuid); ) {
    seen.add(cur.uuid);
    chain.push(cur);
    const parent = typeof cur.parentUuid === "string" ? cur.parentUuid : typeof cur.logicalParentUuid === "string" ? cur.logicalParentUuid : null;
    cur = parent ? byUuid.get(parent) : null;
  }
  return chain.reverse();
}

/** Text the CLI writes into the conversation for its own commands (`/compact`'s output, caveats): not a message. */
const CLI_TEXT_RE = /^\s*<(local-command-stdout|local-command-stderr|local-command-caveat|command-name|command-message|command-args)>/;

const textOf = (content) => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
};

const oneLine = (s, max) => redactStrict(String(s).replace(/\s+/g, " ").trim()).slice(0, max);

/** A tool call's one-line title: the tool's name and what it was called on (never its output). */
function stepTitle(block) {
  const name = typeof block.name === "string" ? block.name.slice(0, 60) : "tool";
  const input = block.input && typeof block.input === "object" ? block.input : {};
  const on = [input.command, input.file_path, input.path, input.pattern, input.url, input.description].find((v) => typeof v === "string" && v.trim());
  return on ? `${name}: ${oneLine(on, STEP_DETAIL_MAX)}` : name;
}

/**
 * The conversation's items, oldest first: `{ kind: "user" | "assistant", id, at, text }` and, with `steps`,
 * `{ kind: "step", id, at, title }` for tool calls and compactions. A user item also has `digest`, the prompt's
 * promptDigest taken before its text is redacted (what the prompt hook and the sent log know it by).
 * @param {object[]} records parsed transcript lines
 */
export function transcriptItems(records, { steps = false } = {}) {
  const items = [];
  for (const r of newestBranch(records)) {
    const at = typeof r.timestamp === "string" ? r.timestamp : null;
    if (r.type === "system") {
      if (steps && r.subtype === "compact_boundary") items.push({ kind: "step", id: r.uuid, at, title: "Context compacted" });
      continue;
    }
    if (!MESSAGE_TYPES.has(r.type) || r.isMeta === true || r.isCompactSummary === true) continue;
    const content = r.message?.content;
    const text = textOf(content).trim();
    if (r.type === "user") {
      if (!text || CLI_TEXT_RE.test(text)) continue;
      items.push({ kind: "user", id: r.uuid, at, text: redactSecrets(text), digest: promptDigest(text) });
      continue;
    }
    if (text) items.push({ kind: "assistant", id: r.uuid, at, text: redactSecrets(text) });
    if (steps && Array.isArray(content)) {
      content.forEach((b, i) => {
        if (b && b.type === "tool_use") items.push({ kind: "step", id: `${r.uuid}#${i}`, at, title: stepTitle(b) });
      });
    }
  }
  return items;
}

/**
 * The session's items from its transcript, or null when there is no readable transcript (missing, unreadable,
 * or nothing in it parses): the caller falls back to the last message the hooks reported.
 * @param {{ sessionId: string, cwd?: string | null, configDir?: string, file?: string, steps?: boolean }} opts
 */
export function readTranscript({ sessionId, cwd, configDir, file, steps = false }) {
  const where = file ?? transcriptPath({ sessionId, cwd, ...(configDir ? { configDir } : {}) });
  if (!where) return null;
  let lines;
  try {
    lines = readTailLines(where);
  } catch {
    return null;
  }
  const records = lines.map(parseLine).filter(Boolean);
  if (!records.length) return null;
  const items = transcriptItems(records, { steps });
  const compactedAt = records.filter((r) => r.type === "system" && r.subtype === "compact_boundary").map((r) => r.timestamp).filter((t) => typeof t === "string").pop() ?? null;
  return { items, compactedAt };
}

const usageCount = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);

/**
 * `context.of` on Claude Code (lib/context-guard.js), from the newest branch of a transcript: the last model activity
 * (the newest message line's time), the context size estimated from the last assistant line's token usage (what it
 * read, cached or not, and wrote), null once a compaction came after it, and the first prompt and last reply for
 * the handoff. Null when nothing in it has a time.
 * @param {object[]} records parsed transcript lines
 */
export function transcriptContext(records) {
  const branch = newestBranch(records);
  let lastMs = null;
  let tokens = null;
  for (const r of branch) {
    const t = Date.parse(r.timestamp ?? "");
    if (MESSAGE_TYPES.has(r.type) && Number.isFinite(t) && (lastMs === null || t > lastMs)) lastMs = t;
    if (r.type === "system" && r.subtype === "compact_boundary") tokens = null;
    const u = r.type === "assistant" ? r.message?.usage : null;
    if (u && typeof u === "object") {
      const sum = usageCount(u.input_tokens) + usageCount(u.cache_creation_input_tokens) + usageCount(u.cache_read_input_tokens) + usageCount(u.output_tokens);
      if (sum > 0) tokens = sum;
    }
  }
  if (lastMs === null) return null;
  const items = transcriptItems(records);
  const firstPrompt = items.find((i) => i.kind === "user")?.text ?? null;
  const lastReply = items.findLast((i) => i.kind === "assistant")?.text ?? null;
  return { lastActivityAt: new Date(lastMs).toISOString(), tokens, firstPrompt, lastReply };
}

/** How much of a transcript's start is read for its first prompt, when the tail doesn't reach back to it. */
export const TRANSCRIPT_HEAD_MAX = 1024 * 1024;

/** The first `max` bytes of a file as lines (a last line cut in half is dropped). */
function readHeadLines(file, max) {
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.alloc(Math.min(max, fstatSync(fd).size));
    let len = 0;
    for (let n; len < buf.length && (n = readSync(fd, buf, len, buf.length - len, len)) > 0; ) len += n;
    const lines = buf.subarray(0, len).toString("utf8").split("\n");
    lines.pop();
    return lines;
  } finally {
    closeSync(fd);
  }
}

/** The session's first prompt, in file order: its first user line that is a message of its own (redacted), or null. */
export function firstPromptOf(records) {
  for (const r of records) {
    if (r?.type !== "user" || r.isSidechain === true || r.isMeta === true || r.isCompactSummary === true) continue;
    const text = textOf(r.message?.content).trim();
    if (text && !CLI_TEXT_RE.test(text)) return redactSecrets(text);
  }
  return null;
}

/**
 * transcriptContext of a session's transcript, or null when there is none to read. A transcript longer than the tail
 * read has its first prompt taken from its start (the tail's first one would be a later message).
 */
export function readTranscriptContext({ sessionId, cwd, configDir, file, tailMax = TRANSCRIPT_TAIL_MAX }) {
  const where = file ?? transcriptPath({ sessionId, cwd, ...(configDir ? { configDir } : {}) });
  if (!where) return null;
  let records;
  let cut = false;
  try {
    cut = statSync(where).size > tailMax;
    records = readTailLines(where, tailMax).map(parseLine).filter(Boolean);
  } catch {
    return null;
  }
  const read = records.length ? transcriptContext(records) : null;
  if (!read || !cut) return read;
  let head;
  try {
    head = readHeadLines(where, TRANSCRIPT_HEAD_MAX).map(parseLine).filter(Boolean);
    // Not in the first part (bookkeeping lines first, or a first prompt longer than it, a pasted log): read further.
    if (!firstPromptOf(head)) head = readHeadLines(where, tailMax).map(parseLine).filter(Boolean);
  } catch {
    head = [];
  }
  // Never the tail's first one, a later message: unknown (the handoff says so) when the start has none.
  return { ...read, firstPrompt: firstPromptOf(head) };
}
