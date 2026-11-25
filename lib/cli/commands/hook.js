import { APPROVAL_KINDS, TURN_OUTCOMES, writeHookEvent } from "../../sessions/hook-events.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `hook --backend <name> --event <turn-ended|approval-requested|approval-resolved|prompt-submitted|session-ended>
     [--session <id>] [--kind <command|file-change|file-read|other>] [--outcome <completed|interrupted|failed>]
     Run by a CLI session's own hook (its JSON on stdin): queues the event for the watcher.`;

/** The hook's input this big is not read: its fields are left out (the flags still say what happened). */
export const HOOK_STDIN_MAX_BYTES = 8 * 1024 * 1024;
/** A hook's stdin is closed at once; one kept open is given up on after this long. */
const STDIN_WAIT_MS = 5_000;

/**
 * The hook's JSON input, or null: none (a console, or nothing piped), not JSON, over HOOK_STDIN_MAX_BYTES or
 * still open after STDIN_WAIT_MS (read so far: dropped). `tooBig` says why one was dropped.
 */
export async function readHookInput(input = process.stdin) {
  if (!input || input.isTTY) return { data: null };
  const chunks = [];
  let size = 0;
  let tooBig = false;
  let timer;
  // Resolves to "what was read" either way: a hook must not hang its CLI, so a stdin left open just ends the read.
  const read = (async () => {
    for await (const chunk of input) {
      size += chunk.length;
      if (size > HOOK_STDIN_MAX_BYTES) {
        tooBig = true;
        break;
      }
      chunks.push(Buffer.from(chunk));
    }
    return true;
  })().catch(() => false);
  const timedOut = new Promise((resolve) => {
    timer = setTimeout(() => resolve(false), STDIN_WAIT_MS);
  });
  let done;
  try {
    done = await Promise.race([read, timedOut]);
  } finally {
    clearTimeout(timer);
  }
  if (!done || tooBig) {
    input.destroy?.();
    return { data: null, tooBig };
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return { data: data && typeof data === "object" && !Array.isArray(data) ? data : null };
  } catch {
    return { data: null };
  }
}

const str = (v) => (typeof v === "string" && v ? v : undefined);

/**
 * The visible text of the turn's last message: a string as it is, or, given content blocks (`[{ type, text }]`, or
 * a message holding them as `content`), only the `text` blocks. Thinking, redacted thinking and tool calls never go
 * into a wake, whatever shape a CLI's hook passes them in.
 */
export function visibleMessageText(value) {
  if (typeof value === "string") return str(value);
  const blocks = Array.isArray(value) ? value : Array.isArray(value?.content) ? value.content : null;
  if (!blocks) return undefined;
  return str(
    blocks
      .filter((b) => b?.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("\n")
      .trim(),
  );
}

/**
 * `hook --backend <name> --event <kind> [--session <id>] [--kind <approval kind>] [--outcome <how a turn ended>]`: run by a CLI session's own
 * hook, it drops one event file in the backend's hook inbox (lib/sessions/hook-events.js) for the watcher. The
 * hook's JSON on stdin gives the fields the hooks of both CLIs pass: `session_id` (when --session is left out),
 * `prompt` (prompt-submitted; only its digest is kept), `last_assistant_message` (turn-ended; its visible text only,
 * visibleMessageText) and, for an
 * approval, `tool_input.command` or `tool_input.file_path` (and `tool_name`: a `Read` is a file read). Nothing it reads is printed.
 */
export async function run({ values }, _cmd, deps = {}) {
  const backend = str(values.backend);
  const event = str(values.event);
  if (!backend || !event) throw new Error("hook requires --backend <name> and --event <turn-ended|approval-requested|approval-resolved|prompt-submitted|session-ended>");
  const { data, tooBig } = await readHookInput(deps.stdin ?? process.stdin);
  const input = data ?? {};
  const sessionId = str(values.session) ?? str(input.session_id) ?? str(input.sessionId);
  if (!sessionId) throw new Error("hook needs the session id: --session <id>, or session_id in the hook's input");
  const tool = input.tool_input && typeof input.tool_input === "object" ? input.tool_input : {};
  const command = str(tool.command);
  const file = str(tool.file_path);
  // A file path is a change unless the hook says the tool only reads it (Claude Code's `tool_name`: Read).
  const readsOnly = str(input.tool_name) === "Read";
  const kind = values.kind !== undefined ? values.kind : command ? "command" : file ? (readsOnly ? "file-read" : "file-change") : "other";
  if (!APPROVAL_KINDS.includes(kind)) throw new Error(`--kind is one of ${APPROVAL_KINDS.join(", ")}`);
  // turn-ended: how the turn ended (left out: completed), e.g. `failed` from Claude Code's StopFailure hook.
  const outcome = str(values.outcome);
  if (outcome !== undefined && !TURN_OUTCOMES.includes(outcome)) throw new Error(`--outcome is one of ${TURN_OUTCOMES.join(", ")}`);
  const { id } = writeHookEvent(
    {
      backend,
      event,
      sessionId,
      prompt: str(input.prompt),
      message: visibleMessageText(input.last_assistant_message) ?? visibleMessageText(input.message),
      outcome,
      approval: { kind, detail: command ?? file },
    },
    deps,
  );
  return {
    ok: true,
    backend,
    event,
    sessionId,
    queued: id,
    ...(tooBig ? { warnings: [`The hook's input was over ${HOOK_STDIN_MAX_BYTES} bytes and was not read`] } : {}),
  };
}
