import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const num = (value) => (Number.isFinite(value) ? value : 0);
const listDir = (dir) => (existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : []);

/** The JSON lines of a session file (a line cut short by a crash is skipped). */
function rowsOf(file) {
  return readFileSync(file, "utf8").split("\n").flatMap((line) => {
    try {
      return line ? [JSON.parse(line)] : [];
    } catch {
      return [];
    }
  });
}

const sum = (list, key) => list.reduce((total, item) => total + item[key], 0);
const names = (values) => [...new Set(values.filter(Boolean))].sort();

const selection = (calls) => ({
  models: names(calls.map((call) => call.model)),
  efforts: names(calls.map((call) => call.effort)),
});

/** Only the root is pinned. Helpers' calls still count in usage and their selections are reported separately. */
export function comparisonError(usage, { model, effort }) {
  const root = usage?.root;
  if (!root?.complete) return "unverified-model-or-effort";
  return root.models.some((m) => m !== model) || root.efforts.some((e) => e !== effort) ? "model-or-effort-mismatch" : null;
}

/**
 * One session's model calls, `{ input, cached, output, model, effort, version }` each: `input` is everything sent, with
 * what came from the prompt cache (`cached`) in it. Claude Code repeats a message's line as it streams; the last counts.
 */
export function claudeCalls(rows) {
  const byId = new Map();
  for (const row of rows) {
    const usage = row.type === "assistant" && row.message?.usage;
    if (!usage || row.message.model === "<synthetic>") continue;
    const cached = num(usage.cache_read_input_tokens);
    byId.set(row.message.id, {
      input: num(usage.input_tokens) + num(usage.cache_creation_input_tokens) + cached,
      cached,
      output: num(usage.output_tokens),
      model: row.message.model,
      effort: row.effort,
      version: row.version,
    });
  }
  return [...byId.values()];
}

/** The same for a Codex session, whose running totals give each call as the step from the one before. */
export function codexCalls(rows) {
  const calls = [];
  let context = {};
  let version;
  let before = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 };
  for (const { type, payload } of rows) {
    if (type === "session_meta") version ??= payload.cli_version;
    if (type === "turn_context") context = payload;
    const total = payload?.type === "token_count" && payload.info?.total_token_usage;
    if (!total || num(total.input_tokens) <= before.input_tokens) continue;
    calls.push({
      input: total.input_tokens - before.input_tokens,
      cached: num(total.cached_input_tokens) - before.cached_input_tokens,
      output: num(total.output_tokens) - before.output_tokens,
      model: context.model,
      effort: context.effort,
      version,
    });
    before = { input_tokens: total.input_tokens, cached_input_tokens: num(total.cached_input_tokens), output_tokens: num(total.output_tokens) };
  }
  return calls;
}

/** A Claude Code session's files: its own, then one per subagent it ran. */
export function claudeFiles(sessionId, home = process.env.CLAUDE_CONFIG_DIR ?? path.join(homedir(), ".claude")) {
  const projects = path.join(home, "projects");
  for (const project of listDir(projects)) {
    const own = path.join(projects, project.name, `${sessionId}.jsonl`);
    if (!existsSync(own)) continue;
    const helpers = path.join(projects, project.name, sessionId, "subagents");
    const found = existsSync(helpers) ? readdirSync(helpers, { recursive: true }).filter((file) => file.endsWith(".jsonl")) : [];
    return [own, ...found.map((file) => path.join(helpers, file))];
  }
  return [];
}

/** A Codex session's files: its own, then those of the subagents under it. Only files written since `sinceMs` are read. */
export function codexFiles(sessionId, sinceMs, home = process.env.CODEX_HOME ?? path.join(homedir(), ".codex")) {
  const root = path.join(home, "sessions");
  const recent = existsSync(root)
    ? readdirSync(root, { recursive: true }).filter((file) => file.endsWith(".jsonl")).map((file) => path.join(root, file)).filter((file) => statSync(file).mtimeMs >= sinceMs)
    : [];
  const own = recent.find((file) => file.endsWith(`-${sessionId}.jsonl`));
  if (!own) return [];
  const metas = recent.map((file) => ({ file, meta: rowsOf(file)[0]?.payload ?? {} }));
  const wanted = new Set([sessionId]);
  const files = [own];
  for (let grew = true; grew; ) {
    grew = false;
    for (const { file, meta } of metas) {
      const parent = meta.source?.subagent?.thread_spawn?.parent_thread_id;
      if (files.includes(file) || !wanted.has(parent)) continue;
      files.push(file);
      wanted.add(meta.id);
      grew = true;
    }
  }
  return files;
}

/**
 * What a run used, over all its `sessions` (`{ provider, id }`) and their subagents, read from the CLIs' own session
 * files, the same way for both sides. Null when a session's file isn't there, so no run is reported as cheaper than it
 * was. `startContext` is the size of the first call: what the agent was given before it did anything.
 */
export function usageOf(sessions, sinceMs, homes = {}) {
  const files = sessions.map(({ provider, id }) => (provider === "claude" ? { read: claudeCalls, files: claudeFiles(id, homes.claude) } : { read: codexCalls, files: codexFiles(id, sinceMs, homes.codex) }));
  if (!files.length || files.some((session) => !session.files.length)) return null;
  const perFile = files.flatMap((session) => session.files.map((file) => session.read(rowsOf(file))));
  const calls = perFile.flat();
  if (!calls.length) return null;
  const [input, cached, output] = ["input", "cached", "output"].map((key) => sum(calls, key));
  return {
    freshInput: input - cached,
    cachedInput: cached,
    output,
    modelCalls: calls.length,
    startContext: perFile[0][0]?.input ?? null,
    subagents: perFile.length - 1,
    ...selection(calls),
    root: { ...selection(perFile[0]), complete: perFile[0].length > 0 && perFile[0].every((call) => Boolean(call.model && call.effort)) },
    helpers: selection(perFile.slice(1).flat()),
    cli: names(calls.map((call) => call.version)),
  };
}
