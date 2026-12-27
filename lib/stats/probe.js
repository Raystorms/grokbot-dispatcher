import { execFile } from "node:child_process";

/** How long one system command of `stats` may take before it is killed, so the whole answer stays near 2 s. */
export const PROBE_TIMEOUT_MS = 1500;

/**
 * Run a system command for `stats`: `{ ok, stdout }`. Never rejects: a command that is missing, fails or times out is
 * `ok: false`, with whatever it had printed by then. `deps.execFile` replaces `execFile` for tests.
 */
export function probe(file, args, { timeoutMs = PROBE_TIMEOUT_MS } = {}, deps = {}) {
  return new Promise((resolve) => {
    try {
      const options = { timeout: timeoutMs, killSignal: "SIGKILL", windowsHide: true, encoding: "utf8" };
      (deps.execFile ?? execFile)(file, args, options, (error, stdout) => resolve({ ok: !error, stdout: String(stdout ?? "") }));
    } catch {
      resolve({ ok: false, stdout: "" });
    }
  });
}
