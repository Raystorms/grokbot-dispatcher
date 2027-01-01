import { findProgram, run } from "./proc.mjs";

/**
 * The plain CLIs, headless, as they come: none of the user's own settings, instructions, skills, plugins or MCP servers.
 * The prompt goes in on stdin, so no shell ever quotes it. Full access matches what the harness's threads run with.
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
    args: ({ model, effort }) => ["exec", "--json", "--ignore-user-config", "-m", model, "--effort", effort, "--dangerously-bypass-approvals-and-sandbox", "-"],
    session(stdout) {
      const events = stdout.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line));
      return { id: events.find((event) => event.type === "thread.started")?.thread_id, ok: events.some((event) => event.type === "turn.completed") };
    },
  },
};

export const plainProgram = (provider) => findProgram(provider);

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
