import { ENV_PREFIX, LEGACY_ENV_PREFIX } from "../lib/env.js";

/**
 * The environment for running the CLI in a test: the given home (HOME and USERPROFILE) and none of
 * the developer's own GROKBOT_DISPATCHER_* / T3BOT_* settings (a data dir, watch dir or backend set
 * there would point the CLI at real data), plus `extra`. The watcher is not started unless `extra`
 * says otherwise.
 */
export function cliEnv(home, extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.toUpperCase().startsWith(ENV_PREFIX) && !k.toUpperCase().startsWith(LEGACY_ENV_PREFIX)) env[k] = v;
  }
  return { ...env, HOME: home, USERPROFILE: home, [`${ENV_PREFIX}NO_WATCH`]: "1", ...extra };
}

/**
 * Run `fn` (sync or async) with HOME and USERPROFILE set to `home` and none of this tool's own
 * settings in process.env (as cliEnv), restoring them afterwards.
 */
export async function withHome(home, fn) {
  const ours = (k) => k.toUpperCase().startsWith(ENV_PREFIX) || k.toUpperCase().startsWith(LEGACY_ENV_PREFIX);
  const saved = Object.fromEntries(Object.keys(process.env).filter((k) => ours(k) || k === "HOME" || k === "USERPROFILE").map((k) => [k, process.env[k]]));
  for (const k of Object.keys(saved)) delete process.env[k];
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    return await fn();
  } finally {
    delete process.env.HOME;
    delete process.env.USERPROFILE;
    for (const k of Object.keys(process.env)) if (ours(k)) delete process.env[k];
    Object.assign(process.env, saved);
  }
}
