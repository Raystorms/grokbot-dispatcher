/**
 * Settings from the environment are `GROKBOT_DISPATCHER_<NAME>`. The `T3BOT_<NAME>` spelling from
 * before the rename is still read when the new one is unset (legacy, may be dropped before the
 * public release).
 */
export const ENV_PREFIX = "GROKBOT_DISPATCHER_";
export const LEGACY_ENV_PREFIX = "T3BOT_";

/** The full variable name for `name` (e.g. "WATCH_DIR" → "GROKBOT_DISPATCHER_WATCH_DIR"). */
export function envName(name) {
  return `${ENV_PREFIX}${name}`;
}

/** The variable envValue reads `name` from: the new one unless only the legacy one is set (non-empty). */
export function envSource(name, env = process.env) {
  const value = env?.[envName(name)];
  return (value === undefined || value === "") && env?.[`${LEGACY_ENV_PREFIX}${name}`] ? `${LEGACY_ENV_PREFIX}${name}` : envName(name);
}

/** `GROKBOT_DISPATCHER_<name>`, else the legacy `T3BOT_<name>` (an empty value counts as unset); undefined when neither is set. */
export function envValue(name, env = process.env) {
  return env?.[envSource(name, env)];
}
