export const ENV_PREFIX = "GROKBOT_DISPATCHER_";

/** The binary run for `codex …`: GROKBOT_DISPATCHER_CODEX_BIN, else `codex` on PATH. */
export const codexBin = (env = process.env) => envValue("CODEX_BIN", env)?.trim() || "codex";

/** The full variable name for `name` (e.g. "WATCH_DIR" → "GROKBOT_DISPATCHER_WATCH_DIR"). */
export function envName(name) {
  return `${ENV_PREFIX}${name}`;
}

/** `GROKBOT_DISPATCHER_<name>`; undefined when not set. */
export function envValue(name, env = process.env) {
  return env?.[envName(name)];
}

/**
 * The T3 thread this process runs in, from `T3CODE_THREAD_ID` (T3 sets it in its threads' shells), else null. A thread
 * that launches another passes it on (`parentThreadId`), so the new thread can take its runtime mode.
 */
export function callingT3ThreadId(env = process.env) {
  // A session grokbot-dispatcher started on another backend (GROKBOT_DISPATCHER_THREAD) runs no T3 thread's launch,
  // whatever T3CODE_THREAD_ID it inherited (one started before that was dropped from their environment).
  if (envValue("THREAD", env)) return null;
  const id = typeof env?.T3CODE_THREAD_ID === "string" ? env.T3CODE_THREAD_ID.trim() : "";
  return id || null;
}

/**
 * `env` without T3CODE_THREAD_ID, for a session grokbot-dispatcher starts on another backend (a Claude Code session, the
 * Codex daemon): a launch from inside it is not run by the T3 thread that started it, so must not take its runtime mode.
 */
export function withoutCallingT3Thread(env = process.env) {
  const { T3CODE_THREAD_ID: _dropped, ...rest } = env ?? {};
  return rest;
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
