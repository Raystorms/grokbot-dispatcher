export const ENV_PREFIX = "GROKBOT_DISPATCHER_";

/** The full variable name for `name` (e.g. "WATCH_DIR" → "GROKBOT_DISPATCHER_WATCH_DIR"). */
export function envName(name) {
  return `${ENV_PREFIX}${name}`;
}

/** `GROKBOT_DISPATCHER_<name>`; undefined when not set. */
export function envValue(name, env = process.env) {
  return env?.[envName(name)];
}

/**
 * A minutes setting in ms: `GROKBOT_DISPATCHER_<name>` in `env` wins over `configValue` (notify.json), each skipped when
 * blank, not a number or not above 0; the first usable one is clamped to `minMinutes` … `maxMinutes`, else `defaultMs`.
 */
export function minutesSettingMs(name, configValue, env, { minMinutes, maxMinutes, defaultMs }) {
  for (const raw of [envValue(name, env), configValue]) {
    if (raw === undefined || raw === null || String(raw).trim() === "") continue;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) continue;
    return Math.round(Math.min(maxMinutes, Math.max(minMinutes, n)) * 60_000);
  }
  return defaultMs;
}
