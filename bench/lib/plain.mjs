import { findProgram, run } from "./proc.mjs";

/**
 * The plain CLIs, headless, as they come: none of the user's own settings, instructions, skills, plugins or MCP servers.
 * The effort is a config key for Codex: `codex exec` has `--effort` only from 0.180. The prompt goes in on stdin, so no shell ever quotes it. Full access matches what the harness's threads run with.
 */
const CLIS = {
  claude: {
    args: ({ model, effort }) => ["-p", "--model", model, "--effort", effort, "--setting-sources", "project,local", "--strict-mcp-config", "--permission-mode", "bypassPermissions", "--output-format", "json"],
    session(stdout) {
      const result = JSON.parse(stdout);
      return { id: result.session_id, ok: result.is_error === false };
    },
  },
  codex: {
    args: ({ model, effort }) => ["exec", "--json", "--ignore-user-config", "-m", model, "-c", `model_reasoning_effort=${effort}`, "--dangerously-bypass-approvals-and-sandbox", "-"],
    session(stdout) {
      const events = stdout.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line));
      return { id: events.find((event) => event.type === "thread.started")?.thread_id, ok: events.some((event) => event.type === "turn.completed") };
    },
  },
};

export const plainProgram = (provider) => findProgram(provider);

/** What stands in the way of a plain run: no such program, or a version that refuses the arguments (`--help` ends it before any turn). */
export async function checkPlain({ provider, model, effort }) {
  const program = plainProgram(provider);
  if (!program) return [`${provider} is not on PATH`];
  const args = CLIS[provider].args({ model, effort }).filter((arg) => arg !== "-");
  const result = await run(program, [...args, "--help"]);
  return result.code === 0 ? [] : [`${provider} refused its arguments: ${(result.stderr || result.stdout).trim().split("\n")[0]}`];
}

/** One run of a plain CLI in `dir`: `{ error, agentMs, sessions }`, `error` null when its turn finished. */
export async function runPlain({ provider, model, effort, prompt, dir, timeoutMs }) {
  const cli = CLIS[provider];
  const result = await run(plainProgram(provider), cli.args({ model, effort }), { cwd: dir, input: prompt, timeoutMs });
  const done = { agentMs: result.ms, sessions: [] };
  if (result.timedOut) return { ...done, error: "timeout" };
  let session;
  try {
    session = cli.session(result.stdout);
  } catch {
    session = { ok: false };
  }
  if (session.id) done.sessions = [{ provider, id: session.id }];
  if (result.code !== 0 || !session.ok) process.stderr.write(`${provider} failed: ${(result.stderr || result.stdout).trim().slice(-400)}\n`);
  return { ...done, error: result.code === 0 && session.ok ? null : "cli-failed" };
}
