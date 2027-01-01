/**
 * The hooks `harness install` adds to each CLI, as `[event, group]` pairs in the CLI's own format. Every one runs
 * bin/harness-hook.mjs. Only the tools a guard or rule looks at start it, so any other call costs nothing.
 *
 * Codex trusts a hook by its place in the file and a hash of its definition, so a change here makes every Codex user
 * review it again: keep what a hook does in lib/harness/, and change this only when the events themselves do.
 */

/** Seconds: a hook that hangs is given up on, and the call goes on. */
const QUICK = 10;
/** A hook that prepares a checkout, as long as a large one takes. */
const CHECKOUT = 900;

/** Files read through the Read tool whose text is a credential; each an `if` of its own, as one holds one rule (`//`: anywhere on the disk). */
const SECRET_READS = ["//**/.lfsconfig", "//**/.git-credentials", "//**/.netrc", "//**/.credentials.json", "//**/auth.json", "//**/.t3/userdata/secrets/**", "//**/.grokbot-dispatcher/**"];

const SCRIPT = "harness-hook.mjs";
/** Whether a handler in a user's settings is one of these. */
export const isOurs = (handler) => [handler?.command, ...(Array.isArray(handler?.args) ? handler.args : [])].some((w) => typeof w === "string" && w.includes(SCRIPT));

/** What a user's settings run for us, `{ node, script }` (each null when it can't be told), or null without a hook of ours. */
export function runIn(settings) {
  const handlers = Object.values(settings.hooks ?? {}).flat().flatMap((group) => (Array.isArray(group?.hooks) ? group.hooks : []));
  const ours = handlers.find(isOurs);
  if (!ours) return null;
  const script = Array.isArray(ours.args) ? ours.args.find((w) => String(w).includes(SCRIPT)) : null;
  if (script) return { node: ours.command ?? null, script };
  const ps = /^& '((?:[^']|'')*)' '((?:[^']|'')*harness-hook\.mjs)'/.exec(ours.command);
  const unquote = (s) => s.replace(/(['‘’‚‛])\1/g, "$1");
  if (ps) return { node: unquote(ps[1]), script: unquote(ps[2]) };
  const [, node, quoted] = /^"([^"]*)" "([^"]*harness-hook\.mjs)"/.exec(ours.command) ?? [];
  return { node: node ?? null, script: quoted ?? null };
}

/** Claude Code: no shell (`args`), so nothing depends on which one a device has. */
function claudeHooks({ node, script }) {
  const run = (timeout, more = {}) => ({ type: "command", command: node, args: [script, "claude"], timeout, ...more });
  return [
    ["SessionStart", { hooks: [run(QUICK)] }],
    ["UserPromptSubmit", { hooks: [run(QUICK)] }],
    ["PreToolUse", { matcher: "Bash|PowerShell|Edit|Write|MultiEdit|NotebookEdit|mcp__t3-code__delegate_task|mcp__t3-code__pull_request_merge", hooks: [run(QUICK)] }],
    ["PreToolUse", { matcher: "mcp__t3-code__t3_thread_launch", hooks: [run(CHECKOUT)] }],
    ["PreToolUse", { matcher: "Read", hooks: SECRET_READS.map((glob) => run(QUICK, { if: `Read(${glob})` })) }],
    ["Stop", { hooks: [run(QUICK)] }],
    ["SubagentStop", { hooks: [run(QUICK)] }],
    ["WorktreeCreate", { hooks: [run(CHECKOUT)] }],
    ["WorktreeRemove", { hooks: [run(QUICK)] }],
  ];
}

/** Windows Codex uses PowerShell. A quoted executable needs the call operator there. Keep other homes' trusted lines unchanged. */
function codexHooks({ node, script, platform = process.platform }) {
  // PowerShell treats curly single quotes as delimiters too.
  const literal = (s) => `'${s.replace(/['‘’‚‛]/g, "$&$&")}'`;
  const command = platform === "win32" ? `& ${literal(node)} ${literal(script)} codex` : `"${node}" "${script}" codex`;
  const run = (timeout) => ({ type: "command", command, timeout });
  return [
    ["SessionStart", { hooks: [run(QUICK)] }],
    ["UserPromptSubmit", { hooks: [run(QUICK)] }],
    ["PreToolUse", { matcher: "^(Bash|apply_patch|mcp__t3[-_]code__(delegate_task|pull_request_merge))$", hooks: [run(QUICK)] }],
    ["PreToolUse", { matcher: "^mcp__t3[-_]code__t3_thread_launch$", hooks: [run(CHECKOUT)] }],
    ["Stop", { hooks: [run(QUICK)] }],
    ["SubagentStop", { hooks: [run(QUICK)] }],
  ];
}

export const hooksFor = (cli, where) => (cli === "codex" ? codexHooks(where) : claudeHooks(where));
