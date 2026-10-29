import { cliSays, runClaude } from "./cli.js";

/**
 * Claude Code's own list of its sessions, `claude agents --json --all` (documented for scripts: it needs no TTY
 * and makes no API call). Each background session has its short `id` (what `attach`, `stop` and `rm` take), the
 * full `sessionId` (what `--resume` takes and the hooks report), `state` (`working`, `blocked`, `done`, `failed`,
 * `stopped`) and, while its process runs, `pid` and `status` (`busy`, `waiting`, `idle`), with `waitingFor` when
 * it waits (`permission prompt`, …). Read defensively: anything that isn't an object with a string id is skipped,
 * and only the fields below are kept.
 */

const AGENTS_TIMEOUT_MS = 30_000;
const STR_MAX = 300;

const str = (v) => (typeof v === "string" && v ? v.slice(0, STR_MAX) : null);

/** One entry as kept (or null when it isn't one). */
export function agentEntry(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const sessionId = str(raw.sessionId);
  const id = str(raw.id);
  if (!sessionId && !id) return null;
  return {
    id,
    sessionId,
    kind: str(raw.kind),
    name: str(raw.name),
    cwd: str(raw.cwd),
    state: str(raw.state),
    status: str(raw.status),
    waitingFor: str(raw.waitingFor),
    pid: Number.isInteger(raw.pid) && raw.pid > 0 ? raw.pid : null,
    startedAt: Number.isFinite(raw.startedAt) ? raw.startedAt : null,
  };
}

/** The entries of `claude agents --json` output (text); throws when it isn't a JSON array. */
export function parseAgents(text) {
  const data = JSON.parse(String(text ?? ""));
  if (!Array.isArray(data)) throw new Error("claude agents --json did not print a list");
  return data.map(agentEntry).filter(Boolean);
}

/**
 * Every session Claude Code lists, finished ones included.
 * @param {{ run?: typeof runClaude }} [deps]
 */
export async function listAgents(deps = {}) {
  const run = deps.run ?? runClaude;
  const res = await run(["agents", "--json", "--all"], { timeoutMs: AGENTS_TIMEOUT_MS });
  if (res.timedOut) throw new Error("claude agents --json timed out");
  if (res.code !== 0) throw new Error(`claude agents --json failed: ${cliSays(res)}`);
  if (res.truncated) throw new Error("claude agents --json printed more than grokbot-dispatcher reads");
  try {
    return parseAgents(res.stdout);
  } catch (e) {
    throw new Error(`claude agents --json printed something grokbot-dispatcher can't read: ${e.message}`);
  }
}

/** The background session with this full session id (or this short id), or null. */
export function findAgent(list, { sessionId, shortId } = {}) {
  const bg = (list ?? []).filter((a) => a.kind === "background" || a.kind == null);
  return (sessionId && bg.find((a) => a.sessionId === sessionId)) || (shortId && bg.find((a) => a.id === shortId)) || null;
}

/**
 * What the session is doing, in the backend's terms:
 * - `busy`: its process runs a turn;
 * - `waiting`: its process waits on the user (a permission prompt or another dialog; `waitingFor` says which);
 * - `idle`: its process runs, nothing to do;
 * - `stopped`: no process (stopped, finished and put away by the supervisor, or failed); `--resume` wakes it.
 */
export function agentActivity(agent) {
  if (!agent || agent.pid == null) return "stopped";
  if (agent.status === "waiting" || agent.state === "blocked") return "waiting";
  if (agent.status === "busy") return "busy";
  return "idle";
}

/** The session waits on a permission decision (as opposed to a question or another dialog). */
export const waitsOnPermission = (agent) => agentActivity(agent) === "waiting" && /permission/i.test(agent?.waitingFor ?? "");
