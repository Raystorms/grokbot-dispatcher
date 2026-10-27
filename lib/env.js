export const ENV_PREFIX = "GROKBOT_DISPATCHER_";

/** The full variable name for `name` (e.g. "WATCH_DIR" → "GROKBOT_DISPATCHER_WATCH_DIR"). */
export function envName(name) {
  return `${ENV_PREFIX}${name}`;
}

/** `GROKBOT_DISPATCHER_<name>`; undefined when not set. */
export function envValue(name, env = process.env) {
  return env?.[envName(name)];
}
