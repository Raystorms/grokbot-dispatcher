import path from "node:path";
import { commandsIn, pathIn } from "./commands.js";

/**
 * A hook's JSON input, from Claude Code or Codex, as one event the router and guards read whichever CLI sent it. The two
 * share the field names (`hook_event_name`, `session_id`, `cwd`, `tool_name`, `tool_input`); what differs is the tools.
 */

/** Hook event names as the harness calls them. */
const EVENTS = {
  SessionStart: "start",
  UserPromptSubmit: "prompt",
  PreToolUse: "tool",
  Stop: "stop",
  SubagentStop: "stop",
  WorktreeCreate: "worktree-create",
  WorktreeRemove: "worktree-remove",
};

/** T3's own tools, by the MCP server name either CLI gives them. */
const T3_TOOL_RE = /^mcp__t3[-_]code__(\w+)$/;
/** A redirect target that is no file of the user's. */
const NO_FILE_RE = /^(?:\/dev\/|nul$|\$|&)/i;

const str = (v) => (typeof v === "string" ? v : "");

/**
 * The event: `{ provider, event, hookEvent, source, sessionId, agentId, cwd, prompt, name, worktreePath, background,
 * action }`, or null for a hook the harness doesn't handle. `background`: a turn ended with work of its own still going.
 * `action` (a tool call only): `{ kind: "command", commands, files }`, `{ kind: "edit", files }`, `{ kind: "read", files }`
 * or `{ kind: "t3", tool, input }`; null for any other tool.
 * @param {"claude" | "codex"} provider
 * @param {object} input the hook's parsed stdin
 */
export function readEvent(provider, input, { platform = process.platform } = {}) {
  const event = EVENTS[input?.hook_event_name];
  if (!event) return null;
  const cwd = str(input.cwd) || process.cwd();
  return {
    provider,
    event,
    hookEvent: input.hook_event_name,
    source: str(input.source),
    sessionId: str(input.session_id),
    agentId: str(input.agent_id),
    cwd,
    prompt: str(input.prompt),
    name: str(input.name),
    worktreePath: str(input.worktree_path),
    background: Array.isArray(input.background_tasks) && input.background_tasks.length > 0,
    action: event === "tool" ? actionOf(provider, input, cwd, platform) : null,
  };
}

function actionOf(provider, input, cwd, platform) {
  const tool = str(input.tool_name);
  const args = input.tool_input ?? {};
  // Codex says so when the files are on another machine: nothing here can be read for it.
  if (input.tool_target_is_remote === true) return null;
  if (tool === "Bash" || tool === "PowerShell") {
    const shell = tool === "PowerShell" || (provider === "codex" && platform === "win32") ? "powershell" : "posix";
    return commandAction(commandText(args.command), { shell, cwd, platform });
  }
  if (tool === "apply_patch") return { kind: "edit", files: patchedFiles(str(args.command ?? args.input), cwd) };
  if (/^(?:Edit|Write|MultiEdit|NotebookEdit)$/.test(tool)) return { kind: "edit", files: named(args, cwd) };
  if (tool === "Read") return { kind: "read", files: named(args, cwd) };
  const t3 = T3_TOOL_RE.exec(tool);
  return t3 ? { kind: "t3", tool: t3[1], input: args } : null;
}

const named = (args, cwd) => [args.file_path, args.notebook_path].filter((f) => typeof f === "string" && f).map((f) => path.resolve(cwd, f));

/** A shell tool's command: text, or an argv list (`["bash", "-lc", "…"]`) whose last word is the script. */
const commandText = (command) => (Array.isArray(command) ? str(command.at(-1)) : str(command));

function commandAction(text, { shell, cwd, platform }) {
  const commands = commandsIn(text, { shell, cwd, platform });
  const files = commands.flatMap((c) => c.writes.filter((w) => !NO_FILE_RE.test(w)).map((w) => pathIn(c.dir, w, platform)).filter(Boolean));
  return { kind: "command", commands, files };
}

/** The files an `apply_patch` text adds, updates, deletes or moves to. */
function patchedFiles(patch, cwd) {
  return [...patch.matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+?)\s*$/gm)].map((m) => path.resolve(cwd, m[1]));
}
