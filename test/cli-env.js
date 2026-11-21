import path from "node:path";
import { ENV_PREFIX } from "../lib/env.js";

/**
 * Where a test's `claude` and `codex` are, unless it names a fake of its own: nowhere (a path in its decoy home that
 * doesn't exist), and the Codex home in the decoy home. So no test ever starts the real Claude Code or Codex (a Codex
 * daemon started by a test outlives it), whatever it ends up calling.
 */
function noRealClis(home) {
  return {
    [`${ENV_PREFIX}CODEX_BIN`]: path.join(home, "no-codex-here"),
    [`${ENV_PREFIX}CLAUDE_BIN`]: path.join(home, "no-claude-here"),
    CODEX_HOME: path.join(home, ".codex"),
  };
}

/**
 * The thread variables T3 and Claude Code set in their threads' shells: a test run from inside one would otherwise
 * launch as from that thread (its runtime mode) or count as inside a dispatched thread. A test that wants one sets it.
 */
const HOST_THREAD_VARS = ["T3CODE_THREAD_ID", "CLAUDE_CODE_SESSION_ID"];

/**
 * The environment for running the CLI in a test: the given home (HOME and USERPROFILE) and none of
 * the developer's own GROKBOT_DISPATCHER_* settings (a data dir, watch dir or backend set
 * there would point the CLI at real data), no real `claude` or `codex` (noRealClis), no host thread (HOST_THREAD_VARS),
 * plus `extra`. The watcher is not started unless `extra`
 * says otherwise, and one that is started never updates this checkout by itself (AUTO_UPDATE=0).
 */
export function cliEnv(home, extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.toUpperCase().startsWith(ENV_PREFIX) && !HOST_THREAD_VARS.includes(k)) env[k] = v;
  }
  return { ...env, HOME: home, USERPROFILE: home, [`${ENV_PREFIX}NO_WATCH`]: "1", [`${ENV_PREFIX}AUTO_UPDATE`]: "0", ...noRealClis(home), ...extra };
}

/**
 * Run `fn` (sync or async) with HOME and USERPROFILE set to `home`, none of this tool's own
 * settings or a host thread in process.env (as cliEnv) and no real `claude` or `codex` to run (noRealClis), restoring
 * them afterwards.
 */
export async function withHome(home, fn) {
  const ours = (k) => k.toUpperCase().startsWith(ENV_PREFIX) || HOST_THREAD_VARS.includes(k);
  const saved = Object.fromEntries(Object.keys(process.env).filter((k) => ours(k) || k === "HOME" || k === "USERPROFILE" || k === "CODEX_HOME").map((k) => [k, process.env[k]]));
  for (const k of Object.keys(saved)) delete process.env[k];
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  Object.assign(process.env, noRealClis(home));
  try {
    return await fn();
  } finally {
    delete process.env.HOME;
    delete process.env.USERPROFILE;
    delete process.env.CODEX_HOME;
    for (const k of Object.keys(process.env)) if (ours(k)) delete process.env[k];
    Object.assign(process.env, saved);
  }
}
